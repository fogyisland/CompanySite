'use strict';

/**
 * 站点设置路由：公开读取（净化后）与管理员保存。
 *
 * 从 server.js 抽出（拆分巨型单体）。
 *
 * @param {import('express').Express} app
 * @param {{db: object, requireAuth: Function}} deps
 */

const { SettingsPolicyError } = require('../lib/settings-policy');

/** 设置字段名 → 操作日志里显示的中文名称。未知字段原样输出，不丢信息。 */
const SETTING_LOG_FIELD_LABELS = {
  companyName: '公司名称',
  description: '网站描述',
  banners: '首页横条',
  adminEmail: '管理员邮箱',
  wechatId: '微信号',
  email: '联系邮箱',
  siteTheme: '站点主题',
  aiConfig: 'AI 配置',
  carddav: 'CardDAV 配置',
  carddavConfig: 'CardDAV 配置'
};

module.exports = function registerSettingsRoutes(app, deps) {
  const { requireAuth, db } = deps;

  app.get('/api/settings', async (req, res) => {
    try {
      const settings = await db.getSettings();
      // 公开端点：移除敏感字段（smtp 密码、AI API Key、CardDAV 账号密码）。
      // CardDAV 整块不外发：servers[].pass 是明文密码，且公开页面没有任何用途
      // （后台走 requireAuth 的 GET /api/carddav）。
      // 注意字段名是 carddavConfig（对应 carddav_config 列）—— 只删 carddav
      // 是删不掉的，密码会原样外发。
      if (settings?.smtp) settings.smtp = { ...settings.smtp, password: undefined };
      if (settings?.aiConfig) settings.aiConfig = { ...settings.aiConfig, apiKey: undefined };
      if (settings && 'carddav' in settings) delete settings.carddav;
      if (settings && 'carddavConfig' in settings) delete settings.carddavConfig;
      res.json(settings);
    } catch (error) {
      console.error('GET /api/settings error:', error);
      res.status(500).json({ error: '服务器错误' });
    }
  });

  // 更新网站设置
  app.put('/api/settings', requireAuth, async (req, res) => {
    try {
      const {
        companyName, description, banners, adminEmail, wechatId, email, siteTheme,
        ai, aiConfig, carddav, carddavConfig
      } = req.body || {};

      const updates = {};
      if (companyName !== undefined) updates.companyName = companyName;
      if (description !== undefined) updates.description = description;
      if (banners !== undefined) updates.banners = banners;
      if (adminEmail !== undefined) updates.adminEmail = adminEmail;
      if (wechatId !== undefined) updates.wechatId = wechatId;
      if (email !== undefined) updates.email = email;
      if (siteTheme !== undefined) updates.siteTheme = siteTheme;

      // SSL 字段（ssl / sslDomain / sslCertPath / sslKeyPath / sslCaPath）
      // 已随「SSL 证书」功能从全站移除：TLS 由 Nginx 终止，应用不参与证书配置，
      // 这里不再接受也不透传，避免出现「提交了却没落库」的假象。

      // AI 配置：apiConfig 与 ai 两个键都认（指向同一列 ai_config）。
      // 空 apiKey 不会被写成空值 —— db 层会保留库里已有的密钥。
      if (aiConfig !== undefined) updates.aiConfig = aiConfig;
      else if (ai !== undefined) updates.aiConfig = ai;

      // CardDAV 配置（可选）。后台页面走 PUT /api/carddav，
      // 这里只是让「整包保存设置」也能带上它（db 层认 carddav / carddavConfig 两种键）。
      if (carddav !== undefined) updates.carddav = carddav;
      if (carddavConfig !== undefined) updates.carddavConfig = carddavConfig;

      // banners 的图片地址会在 db.updateSettings 里过白名单（lib/settings-policy.js），
      // 不合法时抛 SettingsPolicyError —— 这里翻译成 400 + 明确文案，而不是 500。
      let settings;
      try {
        settings = await db.updateSettings(updates);
      } catch (error) {
        if (error instanceof SettingsPolicyError) {
          return res.status(400).json({ error: error.message });
        }
        throw error;
      }

      // 记录操作日志（写日志失败不影响保存结果，但必须留痕）
      const username = req.session.userName || req.session.username || 'admin';
      const changedFields = Object.keys(updates)
        .map(field => SETTING_LOG_FIELD_LABELS[field] || field)
        .join('、');
      // 用 Promise.resolve 包一层：日志失败只落 stderr，不影响已经保存成功的设置。
      Promise.resolve(db.addOperationLog(username, 'SETTINGS_UPDATE', 'website', `修改网站设置：${changedFields || '（无变更）'}`))
        .catch((logError) => console.error('记录设置操作日志失败:', logError));
      res.json(settings);
    } catch (error) {
      console.error('PUT /api/settings error:', error);
      res.status(500).json({ error: '保存设置失败' });
    }
  });

  // ============ API路由 - MCP 设置与令牌申请 ============
  //
  // 后台菜单：系统设置 → MCP（public/admin-mcp.html）
  //
  // 两类凭据：
  //   - 主令牌：.env 的 MCP_TOKEN，全权限，运维逃生口。后台只显示掩码，不展示全文。
  //   - 后台签发的令牌：mcp_tokens 表，带作用域、可吊销、可设有效期。
  //     明文只在签发那一刻返回一次，之后任何接口都拿不回（库里只有 sha256）。
  //
  /** Host 白名单最多 20 条 —— 防滥用 */
};
