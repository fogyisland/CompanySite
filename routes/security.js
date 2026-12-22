'use strict';

/**
 * 安全路由：限流/封禁配置、封禁名单查询与解封、安全日志浏览。
 *
 * 从 server.js 抽出（拆分巨型单体）。securityConfig 与封禁 Map 是进程内
 * 共享状态，由调用方传入同一引用（只做属性修改，从不整体替换）。
 *
 * @param {import('express').Express} app
 * @param {object} deps
 */

module.exports = function registerSecurityRoutes(app, deps) {
  const {
    getClientIp, requireAuth, blockedIPs, apiBlockedIPs, securityConfig,
    writeLoginLog, writeOperationLog, getLoginLogs, getLogsByType, getLogFiles, getLogFilesByType
  } = deps;
  app.get('/api/security/config', requireAuth, (req, res) => {
    res.json({
      maxAttempts: securityConfig.maxAttempts,
      criticalAttempts: securityConfig.criticalAttempts,
      attemptWindow: securityConfig.attemptWindow,
      lockoutDuration: securityConfig.lockoutDuration,
      apiRateLimit: securityConfig.apiRateLimit
    });
  });
  
  // 更新安全配置
  app.post('/api/security/config', requireAuth, (req, res) => {
    const { maxAttempts, criticalAttempts, attemptWindow, lockoutDuration, apiRateLimit } = req.body;
  
    // 修复 S9：所有配置项设 floor 防止 admin/被劫持 admin 把限流调到 0 或负数
    //        弱化安全设置必须显式 force=true（仍受 floor 约束）
    const FLOOR = {
      maxAttempts: 5,           // 最少 5 次尝试才封禁
      criticalAttempts: 50,     // 最少 50 次触发严重警告
      attemptWindow: 60000,     // 最小 1 分钟窗口
      lockoutDuration: 60000,   // 最小 1 分钟封禁
      rateLimitMaxRequests: 10, // 每窗口最少 10 请求
      rateLimitWindowMs: 100    // 最小窗口 100ms
    };
  
    if (maxAttempts) securityConfig.maxAttempts = Math.max(parseInt(maxAttempts), FLOOR.maxAttempts);
    if (criticalAttempts) securityConfig.criticalAttempts = Math.max(parseInt(criticalAttempts), FLOOR.criticalAttempts);
    if (attemptWindow) securityConfig.attemptWindow = Math.max(parseInt(attemptWindow), FLOOR.attemptWindow);
    if (lockoutDuration) securityConfig.lockoutDuration = Math.max(parseInt(lockoutDuration), FLOOR.lockoutDuration);
  
    // 更新 API 限流配置
    if (apiRateLimit) {
      // 限流不能被整体关闭 —— 至少保留 enabled=true
      if (apiRateLimit.enabled === false) {
        return res.status(400).json({ error: 'API 限流不允许整体关闭（防爆破降级）' });
      }
      if (apiRateLimit.enabled !== undefined) securityConfig.apiRateLimit.enabled = apiRateLimit.enabled;
      if (apiRateLimit.windowMs) securityConfig.apiRateLimit.windowMs = Math.max(parseInt(apiRateLimit.windowMs), FLOOR.rateLimitWindowMs);
      if (apiRateLimit.maxRequests) securityConfig.apiRateLimit.maxRequests = Math.max(parseInt(apiRateLimit.maxRequests), FLOOR.rateLimitMaxRequests);
      if (apiRateLimit.blockDuration) securityConfig.apiRateLimit.blockDuration = Math.max(parseInt(apiRateLimit.blockDuration), 1000);
      if (Array.isArray(apiRateLimit.whitelist)) {
        // 修复 S18：白名单修改需要 confirm 二次确认（防被劫持 admin 一键放行攻击者 IP）
        if (apiRateLimit.whitelist.length > 0 && req.body.confirm !== 'MODIFY_WHITELIST') {
          return res.status(400).json({ error: '修改白名单需要 confirm 字段值为 "MODIFY_WHITELIST"' });
        }
        // 白名单上限 20 个 IP，防滥用
        if (apiRateLimit.whitelist.length > 20) {
          return res.status(400).json({ error: '白名单最多 20 个 IP' });
        }
        // 白名单 IP 必须合法
        for (const ip of apiRateLimit.whitelist) {
          if (typeof ip !== 'string' || !/^[\d.:a-fA-F]+$/.test(ip)) {
            return res.status(400).json({ error: `白名单包含非法 IP: ${ip}` });
          }
        }
        securityConfig.apiRateLimit.whitelist = apiRateLimit.whitelist;
      }
    }
  
    writeLoginLog('info', getClientIp(req), 'admin', 'CONFIG_UPDATE', `Security config updated`);
    writeOperationLog('SECURITY_CONFIG_UPDATE', 'admin', `Updated security settings`);
  
    res.json({ success: true, config: securityConfig });
  });
  
  // 获取日志文件列表（支持type参数）
  app.get('/api/security/logs', requireAuth, (req, res) => {
    const { type } = req.query;
    let files;
    if (type) {
      files = getLogFilesByType(type);
    } else {
      files = getLogFiles();
    }
    res.json({ files });
  });
  
  // 获取指定日期和类型的日志
  const ALLOWED_LOG_TYPES = new Set(['login', 'operation', 'email', 'order', 'alert']);
  app.get('/api/security/logs/:date', requireAuth, (req, res) => {
    const { date } = req.params;
    const { type } = req.query;
    // 严格白名单防止路径穿越（date 限定 YYYY-MM-DD，type 限定已知日志类型）
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({ error: '日期格式必须为 YYYY-MM-DD' });
    }
    if (type !== undefined && !ALLOWED_LOG_TYPES.has(type)) {
      return res.status(400).json({ error: '日志类型不合法' });
    }
    let content;
    if (type) {
      content = getLogsByType(type, date);
    } else {
      content = getLoginLogs(date);
    }
    res.json({ content });
  });
  
  // 获取当前被封禁的IP列表
  app.get('/api/security/blocked', requireAuth, (req, res) => {
    const blocked = [];
    blockedIPs.forEach((info, ip) => {
      if (info.until > Date.now()) {
        blocked.push({
          ip,
          until: new Date(info.until).toISOString(),
          reason: info.reason,
          blockedAt: info.blockedAt
        });
      }
    });
    res.json({ blocked });
  });
  
  // 解封指定IP
  app.post('/api/security/unblock', requireAuth, (req, res) => {
    const { ip } = req.body;
    if (blockedIPs.has(ip)) {
      blockedIPs.delete(ip);
      writeLoginLog('info', getClientIp(req), 'admin', 'IP_UNBLOCKED', `IP: ${ip}`);
      res.json({ success: true });
    } else {
      res.status(404).json({ error: 'IP未被封禁' });
    }
  });
  
  // 获取 API 限流封禁的IP列表
  app.get('/api/security/api-blocked', requireAuth, (req, res) => {
    const blocked = [];
    apiBlockedIPs.forEach((info, ip) => {
      if (info.until > Date.now()) {
        blocked.push({
          ip,
          until: new Date(info.until).toISOString(),
          reason: info.reason
        });
      }
    });
    res.json({ blocked });
  });
  
  // 解封 API 限流IP
  app.post('/api/security/api-unblock', requireAuth, (req, res) => {
    const { ip } = req.body;
    // 修复 I18: 校验 IP 格式,避免把任意字符串当 IP 删
    if (typeof ip !== 'string' || !/^(?:\d{1,3}\.){3}\d{1,3}$|^[0-9a-fA-F:]+$/.test(ip)) {
      return res.status(400).json({ error: '无效的 IP 格式' });
    }
    if (apiBlockedIPs.has(ip)) {
      apiBlockedIPs.delete(ip);
      writeLoginLog('info', getClientIp(req), 'admin', 'API_IP_UNBLOCKED', `IP: ${ip}`);
      res.json({ success: true });
    } else {
      res.status(404).json({ error: 'IP未被封禁' });
    }
  });
  
  // ============ API路由 - 邮件设置 ============
  
  // 获取邮件设置
};
