'use strict';

/**
 * MCP 运行时配置与令牌。
 *
 * 由 db.js 拆分而来；对外 API 统一由 db/index.js 聚合，调用方无需改动。
 */

const { getPool, query } = require('./pool');

/**
 * 读取后台保存的 MCP 配置。
 * 返回 null 表示「后台从未保存过」—— 调用方据此回退到环境变量默认值。
 */
async function getStoredMcpConfig() {
  const [rows] = await getPool().query('SELECT mcp_config FROM settings WHERE id = 1 LIMIT 1');
  if (!rows.length || !rows[0].mcp_config) return null;
  try {
    const parsed = JSON.parse(rows[0].mcp_config);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch (e) {
    // 配置损坏时不能让整个请求 500 —— 退回「未配置」，由上层用环境变量兜底
    console.error('[db] mcp_config 解析失败，回退到默认配置:', e.message);
    return null;
  }
}

/**
 * 保存 MCP 配置（覆盖写整份 JSON）。
 */
async function saveMcpConfig(config) {
  const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
  await getPool().query(
    'UPDATE settings SET mcp_config = ?, updated_at = ? WHERE id = 1',
    [JSON.stringify(config), now]
  );
  return getStoredMcpConfig();
}

/**
 * 列出全部 MCP 令牌（不含 token_hash）。
 */
async function listMcpTokens() {
  const [rows] = await getPool().query(
    `SELECT id, name, token_prefix, scopes, created_by, created_at, expires_at, last_used_at, revoked_at
     FROM mcp_tokens ORDER BY id DESC`
  );
  return rows;
}

/**
 * 按 sha256 摘要查令牌（MCP 鉴权的热路径，走 token_hash 唯一索引）。
 */
async function findMcpTokenByHash(tokenHash) {
  const [rows] = await getPool().query(
    'SELECT * FROM mcp_tokens WHERE token_hash = ? LIMIT 1',
    [tokenHash]
  );
  return rows.length ? rows[0] : null;
}

/**
 * 新建一枚令牌记录。token_hash 由调用方算好（lib/mcp/tokens.js）。
 */
async function createMcpToken(record) {
  const [result] = await getPool().query(
    `INSERT INTO mcp_tokens (name, token_hash, token_prefix, scopes, created_by, expires_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      record.name,
      record.tokenHash,
      record.tokenPrefix,
      record.scopes,
      record.createdBy || 'admin',
      record.expiresAt || null
    ]
  );
  const [rows] = await getPool().query(
    `SELECT id, name, token_prefix, scopes, created_by, created_at, expires_at, last_used_at, revoked_at
     FROM mcp_tokens WHERE id = ? LIMIT 1`,
    [result.insertId]
  );
  return rows.length ? rows[0] : null;
}

/**
 * 吊销令牌（软删除：保留记录以便审计「这个令牌存在过、被谁吊销的」）。
 */
async function revokeMcpToken(id) {
  const [result] = await getPool().query(
    'UPDATE mcp_tokens SET revoked_at = NOW() WHERE id = ? AND revoked_at IS NULL',
    [id]
  );
  return { affectedRows: result.affectedRows };
}

/**
 * 更新令牌最后使用时间。
 * 节流：5 分钟内重复使用不写库，避免每次 MCP 调用都产生一条 UPDATE。
 */
async function touchMcpTokenLastUsed(id) {
  const [result] = await getPool().query(
    `UPDATE mcp_tokens SET last_used_at = NOW()
     WHERE id = ? AND (last_used_at IS NULL OR last_used_at < NOW() - INTERVAL 5 MINUTE)`,
    [id]
  );
  return { affectedRows: result.affectedRows };
}

/**
 * 统计当前「有效」的令牌数（未吊销且未过期）——用于判断端点是否处于启用状态。
 */
async function countActiveMcpTokens() {
  const [rows] = await getPool().query(
    `SELECT COUNT(*) AS c FROM mcp_tokens
     WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())`
  );
  return rows.length ? Number(rows[0].c) : 0;
}

module.exports = {
  getStoredMcpConfig,
  saveMcpConfig,
  listMcpTokens,
  findMcpTokenByHash,
  createMcpToken,
  revokeMcpToken,
  touchMcpTokenLastUsed,
  countActiveMcpTokens
};
