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
  // 注：admin 是历史遗留（merge 后已废弃），sessions 由 express-mysql-session 管理 — 均不纳入导出/复制。
  // 表清单需与 prisma/schema.js 的 25 张表保持一致，否则后台「表结构状态」会漏掉新表。
  return ['products', 'product_links', 'settings', 'users', 'orders', 'order_items', 'order_item_codes',
          'user_software_status', 'faqs', 'support_tickets', 'activations', 'installations', 'subscribers',
          'login_logs', 'operation_logs', 'registration_logs', 'activation_logs',
          'telemetry', 'product_docs', 'system_settings', 'device_software_expire',
          'news', 'categories', 'tags', 'mcp_tokens'];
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
  const tables = getAllTables();

  // 优化：数据库可能是远程实例，逐表 tableExists + COUNT(*) 会产生 2N 次往返
  //（25 张表 ≈ 50 次 RTT，实测 13 秒以上，界面像卡死/没初始化）。
  // 改为两次查询：一次 information_schema 批量判存在，一次 UNION ALL 批量取行数。
  let existing = new Set();
  try {
    const [rows] = await getPool().query(
      'SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?)',
      [tables]
    );
    existing = new Set(rows.map((row) => row.name));
  } catch (error) {
    // information_schema 不可用时退回逐表探测，保证状态判断仍能给出结果。
    for (const table of tables) {
      try {
        if (await tableExists(table)) existing.add(table);
      } catch (_) { /* 该表按缺失处理，下面统一给出 missing/error */ }
    }
  }

  const counts = new Map();
  const countErrors = new Set();
  const present = tables.filter((table) => existing.has(table));
  if (present.length) {
    const unionSql = present
      .map((table) => `SELECT '${table.replace(/'/g, "''")}' AS t, COUNT(*) AS c FROM \`${table}\``)
      .join(' UNION ALL ');
    try {
      const [rows] = await getPool().query(unionSql);
      for (const row of rows) counts.set(row.t, row.c || 0);
    } catch (error) {
      // 批量查询失败时记录错误，逐表状态按 error 呈现，避免谎报 0 行。
      for (const table of present) countErrors.add(table);
    }
  }

  const results = tables.map((table) => {
    if (!existing.has(table)) return { table, count: 0, status: 'missing' };
    if (countErrors.has(table)) return { table, count: 0, status: 'error' };
    return { table, count: counts.get(table) || 0, status: 'ok' };
  });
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
