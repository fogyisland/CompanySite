'use strict';

/**
 * 登录 / 操作 / 注册 / 激活日志（数据库表）。
 *
 * 由 db.js 拆分而来；对外 API 统一由 db/index.js 聚合，调用方无需改动。
 */

const { getPool, query } = require('./pool');

/**
 * limit 归一化：正整数，缺省/非法用 fallback，超出上限截断。
 *
 * @param {unknown} value
 * @param {number} fallback 缺省值
 * @param {number} max 上限
 * @returns {number}
 */
function normalizeLimit(value, fallback, max) {
  const parsed = parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(max, parsed);
}

/**
 * offset 归一化：非负整数，非法值按 0 处理。
 *
 * @param {unknown} value
 * @returns {number}
 */
function normalizeOffset(value) {
  const parsed = parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return parsed;
}

async function addLoginLog(username, ip, userAgent, status) {
  await getPool().query("INSERT INTO login_logs (username, ip, user_agent, status) VALUES (?, ?, ?, ?)", [username, ip, userAgent, status]);
  return { success: true };
}

async function addOperationLog(username, action, target, details, ip) {
  await getPool().query("INSERT INTO operation_logs (username, action, target, details, ip) VALUES (?, ?, ?, ?, ?)", [username, action, target, details, ip]);
  return { success: true };
}

async function addRegistrationLog(email, ip, userAgent, status) {
  await getPool().query("INSERT INTO registration_logs (email, ip, user_agent, status) VALUES (?, ?, ?, ?)", [email, ip, userAgent, status]);
  return { success: true };
}

async function addActivationLog(macAddress, softwareName, activationKey, status, ip) {
  await getPool().query("INSERT INTO activation_logs (mac_address, software_name, activation_key, status, ip) VALUES (?, ?, ?, ?, ?)", [macAddress, softwareName, activationKey, status, ip]);
  return { success: true };
}

/**
 * 日志列表（分页）。
 *
 * limit / offset 都做归一化：非法值不会变成 NaN 传给 MySQL，
 * 也不会因为前端传个超大 limit 就把整表拉出来。
 *
 * @param {number|string} [limit]
 * @param {number|string} [offset]
 * @returns {Promise<Array<object>>}
 */
async function getLoginLogs(limit = 100, offset = 0) {
  const safeLimit = normalizeLimit(limit, 100, 200);
  const safeOffset = normalizeOffset(offset);
  const [rows] = await getPool().query(
    "SELECT * FROM login_logs ORDER BY created_at DESC LIMIT ? OFFSET ?",
    [safeLimit, safeOffset]
  );
  return rows.map(row => ({ id: row.id, username: row.username, ip: row.ip, userAgent: row.user_agent, status: row.status, createdAt: row.created_at }));
}

async function getLoginLogsByUsername(username, limit = 20) {
  const safeLimit = normalizeLimit(limit, 20, 200);
  const [rows] = await getPool().query(
    "SELECT * FROM login_logs WHERE username = ? ORDER BY created_at DESC LIMIT ?",
    [username, safeLimit]
  );
  return rows.map(row => ({ id: row.id, username: row.username, ip: row.ip, userAgent: row.user_agent, status: row.status, createdAt: row.created_at }));
}

/**
 * 转义 LIKE 模式里的通配符（! 作为 ESCAPE 字符）。
 *
 * @param {string} value
 * @returns {string}
 */
function escapeLikePattern(value) {
  return String(value).replace(/[!%_]/g, char => '!' + char);
}

/**
 * 构造操作日志的 WHERE 条件与参数。
 *
 * action：精确匹配（PRODUCT_UPDATE）或以 * 结尾的前缀匹配（PRODUCT_*）；
 * keyword：对用户名、操作码、操作对象、详情、IP 做模糊匹配。
 * 过滤值全部走参数占位符，且 action 只允许 [A-Z0-9_*]，非法值直接忽略。
 *
 * @param {{action?: unknown, keyword?: unknown}} [filters]
 * @returns {{where: string, params: Array<string>}}
 */
function buildOperationLogFilter(filters) {
  const source = filters && typeof filters === 'object' ? filters : {};
  const conditions = [];
  const params = [];

  const rawAction = typeof source.action === 'string' ? source.action.trim().toUpperCase() : '';
  if (/^[A-Z0-9_]+\*?$/.test(rawAction)) {
    if (rawAction.endsWith('*')) {
      conditions.push("action LIKE ? ESCAPE '!'");
      params.push(rawAction.slice(0, -1) + '%');
    } else {
      conditions.push('action = ?');
      params.push(rawAction);
    }
  }

  const rawKeyword = typeof source.keyword === 'string' ? source.keyword.trim() : '';
  if (rawKeyword) {
    const like = '%' + escapeLikePattern(rawKeyword) + '%';
    conditions.push(
      "(username LIKE ? ESCAPE '!' OR action LIKE ? ESCAPE '!' OR target LIKE ? ESCAPE '!'" +
      " OR details LIKE ? ESCAPE '!' OR ip LIKE ? ESCAPE '!')"
    );
    params.push(like, like, like, like, like);
  }

  return {
    where: conditions.length > 0 ? ' WHERE ' + conditions.join(' AND ') : '',
    params
  };
}

/**
 * 操作日志（分页 + 可按操作类型 / 关键词过滤）。
 *
 * @param {number|string} [limit]
 * @param {number|string} [offset]
 * @param {{action?: unknown, keyword?: unknown}} [filters]
 * @returns {Promise<Array<object>>}
 */
async function getOperationLogs(limit = 100, offset = 0, filters = {}) {
  const safeLimit = normalizeLimit(limit, 100, 200);
  const safeOffset = normalizeOffset(offset);
  const { where, params } = buildOperationLogFilter(filters);
  const [rows] = await getPool().query(
    'SELECT * FROM operation_logs' + where + ' ORDER BY created_at DESC LIMIT ? OFFSET ?',
    params.concat([safeLimit, safeOffset])
  );
  return rows.map(row => ({ id: row.id, username: row.username, action: row.action, target: row.target, details: row.details, ip: row.ip, createdAt: row.created_at }));
}

/**
 * 注册日志（分页）。
 *
 * @param {number|string} [limit]
 * @param {number|string} [offset]
 * @returns {Promise<Array<object>>}
 */
async function getRegistrationLogs(limit = 100, offset = 0) {
  const safeLimit = normalizeLimit(limit, 100, 200);
  const safeOffset = normalizeOffset(offset);
  const [rows] = await getPool().query(
    "SELECT * FROM registration_logs ORDER BY created_at DESC LIMIT ? OFFSET ?",
    [safeLimit, safeOffset]
  );
  return rows.map(row => ({ id: row.id, email: row.email, ip: row.ip, userAgent: row.user_agent, status: row.status, createdAt: row.created_at }));
}

/**
 * 激活日志（分页）。
 *
 * @param {number|string} [limit]
 * @param {number|string} [offset]
 * @returns {Promise<Array<object>>}
 */
async function getActivationLogs(limit = 100, offset = 0) {
  const safeLimit = normalizeLimit(limit, 100, 200);
  const safeOffset = normalizeOffset(offset);
  const [rows] = await getPool().query(
    "SELECT * FROM activation_logs ORDER BY created_at DESC LIMIT ? OFFSET ?",
    [safeLimit, safeOffset]
  );
  return rows.map(row => ({ id: row.id, macAddress: row.mac_address, softwareName: row.software_name, activationKey: row.activation_key, status: row.status, ip: row.ip, createdAt: row.created_at }));
}

/** 登录日志总条数（配合分页用）。 */
async function getLoginLogsCount() {
  const [rows] = await getPool().query("SELECT COUNT(*) AS c FROM login_logs");
  return Number(rows[0].c) || 0;
}

/**
 * 操作日志总条数（配合分页用，支持与列表相同的过滤条件）。
 *
 * @param {{action?: unknown, keyword?: unknown}} [filters]
 * @returns {Promise<number>}
 */
async function getOperationLogsCount(filters = {}) {
  const { where, params } = buildOperationLogFilter(filters);
  const [rows] = await getPool().query('SELECT COUNT(*) AS c FROM operation_logs' + where, params);
  return Number(rows[0].c) || 0;
}

/** 注册日志总条数（配合分页用）。 */
async function getRegistrationLogsCount() {
  const [rows] = await getPool().query("SELECT COUNT(*) AS c FROM registration_logs");
  return Number(rows[0].c) || 0;
}

/** 激活日志总条数（配合分页用）。 */
async function getActivationLogsCount() {
  const [rows] = await getPool().query("SELECT COUNT(*) AS c FROM activation_logs");
  return Number(rows[0].c) || 0;
}

module.exports = {
  addLoginLog,
  addOperationLog,
  addRegistrationLog,
  addActivationLog,
  getLoginLogs,
  getLoginLogsByUsername,
  getOperationLogs,
  getRegistrationLogs,
  getActivationLogs,
  getLoginLogsCount,
  getOperationLogsCount,
  getRegistrationLogsCount,
  getActivationLogsCount
};
