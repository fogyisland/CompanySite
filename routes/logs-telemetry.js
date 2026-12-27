'use strict';

/**
 * 日志与遥测路由：四类日志列表（分页）、系统统计、遥测上报 / 查询 / 删除。
 *
 * 从 server.js 抽出（拆分巨型单体）。
 *
 * @param {import('express').Express} app
 * @param {object} deps
 */

module.exports = function registerLogsTelemetryRoutes(app, deps) {
  const { db, requireAuth, checkPublicEndpointRateLimit, getClientIp } = deps;

  /** 日志列表默认条数 */
  const LOGS_DEFAULT_LIMIT = 50;
  /** 日志列表单页上限（防止一次拉爆整张表） */
  const LOGS_MAX_LIMIT = 200;

  /**
   * 解析分页参数。
   *
   * limit：正整数，缺省 50，上限 200；
   * offset：非负整数，缺省 0。
   * 非法输入一律回落默认值，不把 NaN 传给 MySQL。
   *
   * @param {object} query
   * @returns {{limit: number, offset: number}}
   */
  function parseLogPagination(query) {
    const source = query && typeof query === 'object' ? query : {};
    const parsedLimit = parseInt(source.limit, 10);
    const parsedOffset = parseInt(source.offset, 10);
    return {
      limit: Number.isFinite(parsedLimit) && parsedLimit > 0
        ? Math.min(LOGS_MAX_LIMIT, parsedLimit)
        : LOGS_DEFAULT_LIMIT,
      offset: Number.isFinite(parsedOffset) && parsedOffset > 0 ? parsedOffset : 0
    };
  }

  /**
   * 四类日志的列表端点 —— 响应形态统一为 { logs, total, limit, offset }。
   *
   * @param {string} slug 路径片段（login / operation / registration / activation）
   * @param {string} label 中文名（错误文案用）
   * @param {Function} fetchLogs 取列表
   * @param {Function} countLogs 取总数
   */
  function registerLogListRoute(slug, label, fetchLogs, countLogs) {
    app.get(`/api/logs/${slug}`, requireAuth, async (req, res) => {
      try {
        const { limit, offset } = parseLogPagination(req.query);
        const logs = await fetchLogs(limit, offset);
        const total = await countLogs();
        res.json({ logs, total, limit, offset });
      } catch (error) {
        console.error(`Error fetching ${slug} logs:`, error);
        res.status(500).json({ error: `获取${label}日志失败` });
      }
    });
  }

  // ============ API路由 - 日志 ============

  // 获取登录日志（需登录）
  registerLogListRoute('login', '登录', (limit, offset) => db.getLoginLogs(limit, offset), () => db.getLoginLogsCount());

  // 获取操作日志（需登录，支持操作类型 / 关键词过滤）
  app.get('/api/logs/operation', requireAuth, async (req, res) => {
    try {
      const { limit, offset } = parseLogPagination(req.query);
      const filters = {
        action: typeof req.query.action === 'string' ? req.query.action : '',
        keyword: typeof req.query.keyword === 'string' ? req.query.keyword : ''
      };
      const logs = await db.getOperationLogs(limit, offset, filters);
      const total = await db.getOperationLogsCount(filters);
      res.json({ logs, total, limit, offset });
    } catch (error) {
      console.error('Error fetching operation logs:', error);
      res.status(500).json({ error: '获取操作日志失败' });
    }
  });

  // 获取注册日志（需登录）
  registerLogListRoute('registration', '注册', (limit, offset) => db.getRegistrationLogs(limit, offset), () => db.getRegistrationLogsCount());

  // 获取激活日志（需登录）
  registerLogListRoute('activation', '激活', (limit, offset) => db.getActivationLogs(limit, offset), () => db.getActivationLogsCount());

  // 获取系统统计（需登录）
  app.get('/api/logs/stats', requireAuth, async (req, res) => {
    try {
      const stats = await db.getSystemStats();
      res.json(stats);
    } catch (error) {
      console.error('Error fetching system stats:', error);
      res.status(500).json({ error: '获取系统统计失败' });
    }
  });

  // ============ API路由 - 遥测 ============

  // 提交遥测数据（公开接口）
  app.post('/api/telemetry', checkPublicEndpointRateLimit, async (req, res) => {
    try {
      const { deviceId, appName, appVersion, firstSeen, events, platform, osVersion } = req.body;
      const clientIp = getClientIp(req);

      if (!deviceId || !appName) {
        return res.status(400).json({ error: 'deviceId and appName are required' });
      }

      await db.addTelemetry({
        deviceId,
        appName,
        appVersion,
        firstSeen,
        events: events || [],
        platform,
        osVersion,
        clientIp,
        userAgent: req.headers['user-agent'] || ''
      });

      res.status(201).json({ success: true });
    } catch (error) {
      console.error('Telemetry error:', error);
      res.status(500).json({ error: 'Failed to submit telemetry' });
    }
  });

  // 获取遥测数据列表（需管理员）
  app.get('/api/telemetry', requireAuth, async (req, res) => {
    try {
      const limit = parseInt(req.query.limit) || 100;
      const offset = parseInt(req.query.offset) || 0;
      const telemetry = await db.getAllTelemetry(limit, offset);
      const total = await db.getTelemetryCount();
      res.json({ data: telemetry, total, limit, offset });
    } catch (error) {
      console.error('Error fetching telemetry:', error);
      res.status(500).json({ error: '获取遥测数据失败' });
    }
  });

  // 获取遥测统计（需管理员）
  app.get('/api/telemetry/stats', requireAuth, async (req, res) => {
    try {
      const stats = await db.getTelemetryStats();
      res.json(stats);
    } catch (error) {
      console.error('Error fetching telemetry stats:', error);
      res.status(500).json({ error: '获取遥测统计失败' });
    }
  });

  // 获取单条遥测记录（需管理员）
  //
  // 路由顺序很重要：这个 :id 必须排在 /api/telemetry/stats 之后，
  // 否则 stats 会被当成 id 命中。
  app.get('/api/telemetry/:id', requireAuth, async (req, res) => {
    try {
      const record = await db.getTelemetryById(req.params.id);
      if (!record) {
        return res.status(404).json({ error: '记录不存在' });
      }
      res.json(record);
    } catch (error) {
      console.error('Error fetching telemetry record:', error);
      res.status(500).json({ error: '获取遥测记录失败' });
    }
  });

  // 删除遥测记录（需管理员）
  app.delete('/api/telemetry/:id', requireAuth, async (req, res) => {
    try {
      await db.deleteTelemetry(req.params.id);
      res.json({ success: true });
    } catch (error) {
      console.error('Error deleting telemetry:', error);
      res.status(500).json({ error: '删除遥测记录失败' });
    }
  });

  // 清空遥测数据（需管理员）
  app.delete('/api/telemetry', requireAuth, async (req, res) => {
    try {
      await db.clearTelemetry();
      res.json({ success: true });
    } catch (error) {
      console.error('Error clearing telemetry:', error);
      res.status(500).json({ error: '清空遥测数据失败' });
    }
  });
};
