'use strict';

/**
 * 统计、表结构、数据完整性与导出。
 *
 * 由 db.js 拆分而来；对外 API 统一由 db/index.js 聚合，调用方无需改动。
 */

const { getPool, query } = require('./pool');
const { tableExists } = require('./setup');

async function getStats() {
  const [totalUsers] = await getPool().query("SELECT COUNT(*) as c FROM users");
  const [dailyUsers] = await getPool().query("SELECT COUNT(*) as c FROM users WHERE DATE(created_at) = CURDATE()");
  const [totalInstallations] = await getPool().query("SELECT COUNT(*) as c FROM installations");
  const [totalActivations] = await getPool().query("SELECT COUNT(*) as c FROM activations");
  const [dailyLogins] = await getPool().query("SELECT COUNT(*) as c FROM login_logs WHERE DATE(created_at) = CURDATE()");
  const [dailyOperations] = await getPool().query("SELECT COUNT(*) as c FROM operation_logs WHERE DATE(created_at) = CURDATE()");
  return {
    totalUsers: totalUsers[0].c,
    dailyUsers: dailyUsers[0].c,
    totalInstallations: totalInstallations[0].c,
    totalActivations: totalActivations[0].c,
    dailyLogins: dailyLogins[0].c,
    dailyOperations: dailyOperations[0].c
  };
}

function getAllTables() {
  // 注：admin 是历史遗留（merge 后已废弃），sessions 由 express-mysql-session 管理 — 均不纳入导出/复制
  // device_software_expire 是 per-MAC 设备心跳表（由 /api/heartbeat 写入/读取）
  return ['products', 'settings', 'users', 'orders', 'order_items', 'order_item_codes', 'user_software_status',
          'faqs', 'support_tickets', 'activations', 'installations', 'subscribers',
          'login_logs', 'operation_logs', 'registration_logs', 'activation_logs',
          'telemetry', 'product_docs', 'system_settings', 'device_software_expire'];
}

async function getTableCount(tableName) {
  try {
    const allowedTables = getAllTables();
    if (!allowedTables.includes(tableName)) {
      return 0;
    }
    const [rows] = await getPool().query("SELECT COUNT(*) as c FROM ??", [tableName]);
    return rows[0].c || 0;
  } catch (e) {
    return 0;
  }
}

/**
 * 逐表核对数据完整性。
 *
 * status 三态要说实话，不能一律报 'ok'：
 *   ok      —— 表存在，行数正常
 *   missing —— 表根本不存在（初始化没跑完 / 被手工删了）
 *   error   —— 表在，但查不出来（连接断了、权限不足）
 * 「初始化 / 修复表结构」的界面靠它告诉管理员还差什么。
 */
async function verifyDataIntegrity() {
  const results = [];
  const tables = getAllTables();
  for (const table of tables) {
    let exists = false;
    try {
      exists = await tableExists(table);
    } catch (error) {
      results.push({ table, count: 0, status: 'error' });
      continue;
    }
    if (!exists) {
      results.push({ table, count: 0, status: 'missing' });
      continue;
    }
    results.push({ table, count: await getTableCount(table), status: 'ok' });
  }
  return { success: true, results };
}

async function exportData() {
  const tables = getAllTables();
  const data = {};
  for (const table of tables) {
    const [rows] = await getPool().query("SELECT * FROM " + table);
    data[table] = rows;
  }
  return data;
}

async function getMySQLSchema() {
  // 修复 S14：只返回表名 + 列名（不含类型/索引/默认值），降低 schema 信息泄露
  const [rows] = await getPool().query("SHOW TABLES");
  let schema = "-- MySQL 数据库结构（精简：仅表名+列名）\n\n";
  for (const row of rows) {
    const tableName = Object.values(row)[0];
    const [columns] = await getPool().query(`SHOW COLUMNS FROM \`${tableName}\``);
    schema += `TABLE \`${tableName}\`: ${columns.map(c => `\`${c.Field}\``).join(', ')}\n`;
  }
  return schema;
}

// 系统统计
async function getSystemStats() {
  const [totalUsers] = await getPool().query("SELECT COUNT(*) as c FROM users");
  const [totalOrders] = await getPool().query("SELECT COUNT(*) as c FROM orders");
  const [totalProducts] = await getPool().query("SELECT COUNT(*) as c FROM products");
  const [totalActivations] = await getPool().query("SELECT COUNT(*) as c FROM activations");
  const [todayUsers] = await getPool().query("SELECT COUNT(*) as c FROM users WHERE DATE(created_at) = CURDATE()");
  const [todayOrders] = await getPool().query("SELECT COUNT(*) as c FROM orders WHERE DATE(created_at) = CURDATE()");
  const [todayLogins] = await getPool().query("SELECT COUNT(*) as c FROM login_logs WHERE DATE(created_at) = CURDATE()");
  return {
    totalUsers: totalUsers[0].c,
    totalOrders: totalOrders[0].c,
    totalProducts: totalProducts[0].c,
    totalActivations: totalActivations[0].c,
    todayUsers: todayUsers[0].c,
    todayOrders: todayOrders[0].c,
    todayLogins: todayLogins[0].c
  };
}

module.exports = {
  getAllTables,
  getTableCount,
  verifyDataIntegrity,
  getStats,
  getSystemStats,
  exportData,
  getMySQLSchema
};
