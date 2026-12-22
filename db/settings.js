'use strict';

/**
 * 站点设置（settings 表）读写。
 *
 * 由 db.js 拆分而来；对外 API 统一由 db/index.js 聚合，调用方无需改动。
 */

const { getPool, query } = require('./pool');

const { assertSafeLogoUrl, assertSafeBanners, sanitizeSettingsForRead } = require('../lib/settings-policy');

/**
 * 解析 settings 表里的 JSON 文本列。
 *
 * banners / ai_config / carddav_config 都是 text 列，存的是 JSON。
 * 历史上如果被写坏过一次，JSON.parse 会直接把整个 /api/settings 打挂，
 * 这里降级成空值并留下日志，不让一个坏字段拖垮整站设置接口。
 *
 * @param {string|null|undefined} raw 列的原始文本
 * @param {*} fallback 解析失败 / 为空时的兜底值
 * @param {string} label 日志里用的字段名
 * @returns {*}
 */
function parseSettingsJson(raw, fallback, label) {
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed === null || parsed === undefined ? fallback : parsed;
  } catch (err) {
    console.error(`[settings] ${label} 字段不是合法 JSON，已按默认值处理:`, err.message);
    return fallback;
  }
}

/**
 * 合并 AI 配置：新提交的配置里 apiKey 为空时，保留库里已有的 key。
 *
 * 背景：GET /api/settings 不外发 apiKey（公开端点不能带明文密钥），
 * 前端把它原样 PUT 回来时 apiKey 就是空串。若照单全收，管理员只是改了个
 * 模型名就会把已存的密钥抹掉，AI 功能随之失效且没有任何提示。
 *
 * @param {*} incoming 新提交的配置（非对象时原样返回）
 * @returns {Promise<*>}
 */
async function mergeAiConfigKeepingApiKey(incoming) {
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
    return incoming;
  }
  const incomingKey = typeof incoming.apiKey === 'string' ? incoming.apiKey.trim() : '';
  if (incomingKey) return Object.assign({}, incoming);

  const [rows] = await getPool().query("SELECT ai_config FROM settings WHERE id = 1");
  const existing = rows.length > 0 ? parseSettingsJson(rows[0].ai_config, null, 'ai_config') : null;
  const existingKey = existing && typeof existing.apiKey === 'string' ? existing.apiKey : '';
  if (!existingKey) return Object.assign({}, incoming);
  return Object.assign({}, incoming, { apiKey: existingKey });
}

async function getSettings() {
  const [rows] = await getPool().query("SELECT * FROM settings WHERE id = 1");
  if (rows.length === 0) return null;
  const row = rows[0];

  const parsedBanners = parseSettingsJson(row.banners, [], 'banners');
  const rawBanners = Array.isArray(parsedBanners) ? parsedBanners : [];

  // 读路径净化：logo / 横条图片地址会被 40 多个页面直接拼进 <img src="...">。
  // 写路径已经收口（见 updateSettings），这里再挡一次是为了覆盖历史存量数据，
  // 以及未来新增的写入口。被拦下的值会落日志，不静默丢弃。
  const sanitized = sanitizeSettingsForRead({ logo: row.logo, banners: rawBanners });
  for (const warning of sanitized.warnings) {
    console.warn('[settings]', warning);
  }

  return {
    companyName: row.company_name,
    logo: sanitized.logo,
    description: row.description,
    banners: sanitized.banners,
    // SSL 证书配置已于 2026-12-22 从全站移除（TLS 由 Nginx 终止，应用不参与）。
    // 数据库列保留不动（不做迁移、不丢历史数据），但不再对外暴露、也不再允许写入。
    smtp: {
      host: row.smtp_host,
      port: row.smtp_port,
      user: row.smtp_user,
      password: row.smtp_password,
      from: row.smtp_from,
      secure: row.smtp_secure === 1
    },
    wechatId: row.wechat_id,
    adminEmail: row.admin_email,
    aiConfig: parseSettingsJson(row.ai_config, null, 'ai_config'),
    carddavConfig: parseSettingsJson(row.carddav_config, null, 'carddav_config'),
    siteTheme: row.site_theme || 'minimal',
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

async function getSmtpConfig() {
  const [rows] = await getPool().query("SELECT smtp_host, smtp_port, smtp_user, smtp_password, smtp_from, smtp_secure FROM settings WHERE id = 1");
  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    host: row.smtp_host,
    port: row.smtp_port,
    user: row.smtp_user,
    password: row.smtp_password,
    from: row.smtp_from,
    secure: row.smtp_secure === 1
  };
}

/**
 * 写入站点设置。
 *
 * logo 与 banners 在这里做**写路径收口**：
 *   - logo 会被 40 多个页面直接拼进 `<img src="...">`；
 *   - 横条的 image 会被拼进 CSS url() 与 HTML 属性。
 * 它们的写入路径有好几条（上传、导入、MCP），逐条在前端转义不现实，
 * 也不可靠 —— 在这里（所有写路径的汇合点）卡住一次，40 多个渲染点一次性受益。
 *
 * 校验规则见 lib/settings-policy.js（唯一事实来源）。
 * 校验失败抛 SettingsPolicyError，由调用方（server.js）转成 400 + 明确文案。
 *
 * @param {object} settings
 * @returns {Promise<object>} 写入后的最新设置
 */
async function updateSettings(settings) {
  const updates = [];
  const values = [];
  if (settings.companyName !== undefined) { updates.push("company_name = ?"); values.push(settings.companyName); }
  if (settings.logo !== undefined) { updates.push("logo = ?"); values.push(assertSafeLogoUrl(settings.logo)); }
  if (settings.description !== undefined) { updates.push("description = ?"); values.push(settings.description); }
  if (settings.banners !== undefined) { updates.push("banners = ?"); values.push(JSON.stringify(assertSafeBanners(settings.banners))); }
  // 注意：SSL 相关列（ssl_domain / ssl_cert_path / ssl_key_path / ssl_ca_path）
  // 已于 2026-12-22 随「SSL 证书」功能从全站移除，不再提供写入通道。
  // 列本身保留在表里（不做迁移），避免丢失历史数据。
  if (settings.smtp) {
    if (settings.smtp.host !== undefined) { updates.push("smtp_host = ?"); values.push(settings.smtp.host); }
    if (settings.smtp.port !== undefined) { updates.push("smtp_port = ?"); values.push(settings.smtp.port); }
    if (settings.smtp.user !== undefined) { updates.push("smtp_user = ?"); values.push(settings.smtp.user); }
    if (settings.smtp.password !== undefined) { updates.push("smtp_password = ?"); values.push(settings.smtp.password); }
    if (settings.smtp.from !== undefined) { updates.push("smtp_from = ?"); values.push(settings.smtp.from); }
    if (settings.smtp.secure !== undefined) { updates.push("smtp_secure = ?"); values.push(settings.smtp.secure ? 1 : 0); }
  }
  if (settings.email) {
    if (settings.email.host !== undefined) { updates.push("smtp_host = ?"); values.push(settings.email.host); }
    if (settings.email.port !== undefined) { updates.push("smtp_port = ?"); values.push(settings.email.port); }
    if (settings.email.user !== undefined) { updates.push("smtp_user = ?"); values.push(settings.email.user); }
    if (settings.email.password !== undefined) { updates.push("smtp_password = ?"); values.push(settings.email.password); }
    if (settings.email.from !== undefined) { updates.push("smtp_from = ?"); values.push(settings.email.from); }
    if (settings.email.secure !== undefined) { updates.push("smtp_secure = ?"); values.push(settings.email.secure ? 1 : 0); }
  }
  if (settings.wechatId !== undefined) { updates.push("wechat_id = ?"); values.push(settings.wechatId); }
  if (settings.adminEmail !== undefined) { updates.push("admin_email = ?"); values.push(settings.adminEmail); }
  // AI 配置：apiKey 为空时保留库里已有的密钥（见 mergeAiConfigKeepingApiKey）。
  // aiConfig / ai 两个键都认，指向同一列（ai_config）—— 只写一次，
  // 否则同一条 UPDATE 里会出现两个 ai_config = ?，MySQL 直接报「列被指定两次」。
  const aiIncoming = settings.aiConfig !== undefined
    ? settings.aiConfig
    : (settings.ai !== undefined ? settings.ai : undefined);
  if (aiIncoming !== undefined) {
    updates.push("ai_config = ?");
    values.push(JSON.stringify(await mergeAiConfigKeepingApiKey(aiIncoming)));
  }
  // CardDAV：carddavConfig 是表里的名字（carddav_config），carddav 是历史别名。
  const carddavIncoming = settings.carddavConfig !== undefined
    ? settings.carddavConfig
    : (settings.carddav !== undefined ? settings.carddav : undefined);
  if (carddavIncoming !== undefined) {
    updates.push("carddav_config = ?");
    values.push(JSON.stringify(carddavIncoming));
  }
  if (settings.siteTheme !== undefined) { updates.push("site_theme = ?"); values.push(settings.siteTheme); }
  updates.push("updated_at = ?");
  values.push(new Date().toISOString().slice(0,19).replace('T',' '));
  values.push(1);
  await getPool().query("UPDATE settings SET " + updates.join(", ") + " WHERE id = ?", values);
  return getSettings();
}

module.exports = {
  getSettings,
  getSmtpConfig,
  updateSettings
};
