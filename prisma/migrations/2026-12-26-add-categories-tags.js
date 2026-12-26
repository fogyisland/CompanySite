/**
 * One-shot migration: add categories / tags controlled vocabularies
 *
 * 2026-12-26：为「桌面端内容管理工具」补齐服务端的分类 / 标签底座
 *   - categories：分类受控词表（name / slug / type / sort_order）
 *   - tags：标签受控词表（name / slug）
 *   - products.tags：JSON 数组，元素是 tags 表的 **slug**
 *   - news.tags：JSON 数组，元素是 tags 表的 **slug**
 *
 * 关键约束（不要在后续迁移里改掉）：
 *   - products.category / news.category **继续存分类的显示名**，
 *     不改成外键、不改现有数据语义 —— 前台页面直接读这两个字段展示与筛选。
 *   - 分类改名时由 routes/content-admin.js 同步更新引用（按名字匹配）。
 *   - slug 全局唯一；tags 里存的是 slug 而不是 name。
 *
 * 幂等：重复运行无副作用
 *   - 列：INFORMATION_SCHEMA 查了才 ALTER
 *   - 表：CREATE TABLE IF NOT EXISTS
 *
 * 纯新增：只 CREATE TABLE / ADD COLUMN，不删列、不改已有列的数据。
 * 正常情况下服务器启动时 db/setup.js:createTablesIfNotExist() 会自动建好；
 * 本脚本用于「不想重启 / 想在受控窗口里显式执行」的场景。
 */
const mysql = require('mysql2/promise');
require('dotenv').config();

const CREATE_CATEGORIES_TABLE = `CREATE TABLE IF NOT EXISTS categories (
  id INT PRIMARY KEY AUTO_INCREMENT,
  name VARCHAR(100) NOT NULL,
  slug VARCHAR(100) NOT NULL,
  type ENUM('products','news','both') DEFAULT 'both',
  sort_order INT DEFAULT 0,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uk_categories_slug (slug),
  INDEX idx_categories_type_sort (type, sort_order)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;

const CREATE_TAGS_TABLE = `CREATE TABLE IF NOT EXISTS tags (
  id INT PRIMARY KEY AUTO_INCREMENT,
  name VARCHAR(60) NOT NULL,
  slug VARCHAR(60) NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uk_tags_slug (slug)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;

/**
 * 列是否已存在。
 *
 * @param {import('mysql2/promise').PoolConnection} conn
 * @param {string} schema 库名
 * @param {string} table 表名
 * @param {string} column 列名
 * @returns {Promise<boolean>}
 */
async function columnExists(conn, schema, table, column) {
  const [rows] = await conn.query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    [schema, table, column]
  );
  return rows.length > 0;
}

(async () => {
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST,
    port: parseInt(process.env.DB_PORT || '3306', 10),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME
  });

  try {
    const schema = process.env.DB_NAME;

    // 1) products.tags
    if (await columnExists(conn, schema, 'products', 'tags')) {
      console.log('[skip] products.tags 已存在');
    } else {
      console.log('[alter] products ADD COLUMN tags');
      await conn.query('ALTER TABLE products ADD COLUMN tags JSON');
    }

    // 2) news.tags
    if (await columnExists(conn, schema, 'news', 'tags')) {
      console.log('[skip] news.tags 已存在');
    } else {
      console.log('[alter] news ADD COLUMN tags');
      await conn.query('ALTER TABLE news ADD COLUMN tags JSON');
    }

    // 3) categories 表
    console.log('[create] categories');
    await conn.query(CREATE_CATEGORIES_TABLE);

    // 4) tags 表
    console.log('[create] tags');
    await conn.query(CREATE_TAGS_TABLE);

    console.log('[done] 分类 / 标签词表与 tags 列已就绪');
  } catch (err) {
    console.error('[fail]', err.message);
    process.exit(1);
  } finally {
    await conn.end();
  }
})();
