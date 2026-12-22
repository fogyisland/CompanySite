'use strict';

/**
 * 共享连接池状态与查询原语。
 *
 * 由 db.js 拆分而来：连接池是进程级单例，其它子模块通过 getPool() 取用；
 * 初始化/切换由 setup 模块通过 setPool() 写入。
 */

let mysqlPool = null;

/** 当前连接池（未初始化时为 null）。 */
function getPool() {
  return mysqlPool;
}

/** 写入连接池（仅供 setup 模块的初始化/切换使用）。 */
function setPool(pool) {
  mysqlPool = pool;
}

async function withTransaction(fn) {
  if (!mysqlPool) throw new Error('MySQL pool not initialized');
  const conn = await mysqlPool.getConnection();
  try {
    await conn.beginTransaction();
    const result = await fn(conn);
    await conn.commit();
    return result;
  } catch (err) {
    try { await conn.rollback(); } catch (_) { /* ignore rollback errors */ }
    throw err;
  } finally {
    conn.release();
  }
}

// 通用查询
async function query(sql, params = []) {
  try {
    const [rows] = await mysqlPool.query(sql, params);
    return rows;
  } catch (e) {
    console.error('Query error:', e.message);
    throw e;
  }
}

// 返回 { columns, values } 格式
async function dbQuery(sql, params = []) {
  const rows = await query(sql, params);
  if (Array.isArray(rows) && rows.length > 0) {
    const columns = Object.keys(rows[0]);
    const values = rows.map(row => columns.map(col => row[col]));
    return { columns, values };
  }
  return { columns: [], values: [] };
}

// 执行写操作（INSERT/UPDATE/DELETE）
async function runQuery(sql, params = []) {
  await mysqlPool.query(sql, params);
  return { success: true };
}

module.exports = {
  getPool,
  setPool,
  withTransaction,
  query,
  dbQuery,
  runQuery,
};
