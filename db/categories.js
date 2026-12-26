'use strict';

/**
 * 分类（categories）与标签（tags）两张受控词表的数据访问。
 *
 * 与 products / news 的关系：
 *   - products.category / news.category 继续存**分类的显示名**（如「开发工具」），
 *     不改外键、不改语义 —— 前台页面直接读这两个字段展示与筛选。
 *   - 分类改名时，本模块会把引用它的 products.category / news.category 一并改掉，
 *     保证「词表」与「引用」不会因为改名而脱节。
 *   - products.tags / news.tags 存 JSON 数组，元素是 **tag 的 slug**。
 *
 * 本模块只做「存取 + 计数」，不做业务判断（唯一性、冲突、删除保护在路由层）。
 */

const { getPool } = require('./pool');
const { parseTagsJson, dedupeStrings } = require('../lib/taxonomy-policy');

/** 分类表的可写列白名单 —— 拼 SQL 时只从这里取列名。 */
const CATEGORY_COLUMNS = 'id, name, slug, type, sort_order';

/** 标签表的可写列白名单。 */
const TAG_COLUMNS = 'id, name, slug';

/**
 * 数据库行 → 领域对象。
 *
 * @param {object} row
 * @returns {{id: number, name: string, slug: string, type: string, sortOrder: number}}
 */
function mapCategory(row) {
  return {
    id: Number(row.id),
    name: row.name,
    slug: row.slug,
    type: row.type,
    sortOrder: Number(row.sort_order) || 0
  };
}

/**
 * 数据库行 → 标签领域对象。
 *
 * @param {object} row
 * @returns {{id: number, name: string, slug: string}}
 */
function mapTag(row) {
  return {
    id: Number(row.id),
    name: row.name,
    slug: row.slug
  };
}

/**
 * 一次性统计所有分类名下的引用数（产品 / 动态各一份）。
 *
 * 按名字匹配 —— 因为 products.category / news.category 存的就是显示名。
 * 用两条 GROUP BY 而不是逐个分类 COUNT：分类数量是几十级别，
 * 逐个查会变成 N+1。
 *
 * @returns {Promise<Map<string, {productCount: number, newsCount: number}>>}
 */
async function loadCategoryUsageMap() {
  const [productRows] = await getPool().query(
    "SELECT category, COUNT(*) AS c FROM products WHERE category IS NOT NULL AND category <> '' GROUP BY category"
  );
  const [newsRows] = await getPool().query(
    "SELECT category, COUNT(*) AS c FROM news WHERE category IS NOT NULL AND category <> '' GROUP BY category"
  );

  const usage = new Map();
  const ensure = (name) => {
    if (!usage.has(name)) usage.set(name, { productCount: 0, newsCount: 0 });
    return usage.get(name);
  };
  for (const row of productRows) ensure(row.category).productCount = Number(row.c) || 0;
  for (const row of newsRows) ensure(row.category).newsCount = Number(row.c) || 0;
  return usage;
}

/**
 * 列出分类。
 *
 * type 过滤语义（按「这份内容能用哪些分类」理解）：
 *   - 'products' → type IN ('products', 'both')
 *   - 'news'    → type IN ('news', 'both')
 *   - 'both'    → type = 'both'（两边通用的那批）
 *   - 不传       → 全部
 *
 * @param {{type?: string}} [options]
 * @returns {Promise<Array<object>>}
 */
async function listCategories(options = {}) {
  let sql = 'SELECT ' + CATEGORY_COLUMNS + ' FROM categories';
  const type = typeof options.type === 'string' ? options.type.trim().toLowerCase() : '';
  if (type === 'products') {
    sql += " WHERE type IN ('products', 'both')";
  } else if (type === 'news') {
    sql += " WHERE type IN ('news', 'both')";
  } else if (type === 'both') {
    sql += " WHERE type = 'both'";
  }
  sql += ' ORDER BY sort_order ASC, id ASC';

  const [rows] = await getPool().query(sql);
  const usage = await loadCategoryUsageMap();
  return rows.map((row) => {
    const category = mapCategory(row);
    const counts = usage.get(category.name) || { productCount: 0, newsCount: 0 };
    return {
      id: category.id,
      name: category.name,
      slug: category.slug,
      type: category.type,
      sortOrder: category.sortOrder,
      productCount: counts.productCount,
      newsCount: counts.newsCount
    };
  });
}

/**
 * 按 id 取分类。
 *
 * @param {number} id
 * @returns {Promise<object|null>}
 */
async function getCategoryById(id) {
  const [rows] = await getPool().query(
    'SELECT ' + CATEGORY_COLUMNS + ' FROM categories WHERE id = ?',
    [id]
  );
  if (!rows.length) return null;
  return mapCategory(rows[0]);
}

/**
 * 按显示名查分类（引用计数的匹配依据）。
 *
 * @param {string} name
 * @returns {Promise<object|null>}
 */
async function findCategoryByName(name) {
  const [rows] = await getPool().query(
    'SELECT ' + CATEGORY_COLUMNS + ' FROM categories WHERE name = ? LIMIT 1',
    [name]
  );
  if (!rows.length) return null;
  return mapCategory(rows[0]);
}

/**
 * 按 slug 查分类。
 *
 * @param {string} slug
 * @returns {Promise<object|null>}
 */
async function findCategoryBySlug(slug) {
  const [rows] = await getPool().query(
    'SELECT ' + CATEGORY_COLUMNS + ' FROM categories WHERE slug = ? LIMIT 1',
    [slug]
  );
  if (!rows.length) return null;
  return mapCategory(rows[0]);
}

/**
 * 新建分类。
 *
 * @param {{name: string, slug: string, type: string, sortOrder: number}} payload
 * @returns {Promise<{id: number, slug: string}>}
 */
async function createCategory(payload) {
  const [result] = await getPool().query(
    'INSERT INTO categories (name, slug, type, sort_order) VALUES (?, ?, ?, ?)',
    [payload.name, payload.slug, payload.type, payload.sortOrder]
  );
  return { id: Number(result.insertId), slug: payload.slug };
}

/**
 * 更新分类；**改名时同步更新引用它的产品与动态的 category 字段**。
 *
 * 全程一个事务：分类改名与引用改名必须同时成功，否则会出现
 * 「词表里叫新名字、内容里还是旧名字」的半吊子状态。
 *
 * 未提供的字段（undefined）保持原值不动。
 *
 * @param {number} id
 * @param {{name?: string, slug?: string, type?: string, sortOrder?: number}} payload
 * @returns {Promise<object|null>} 更新后的分类；id 不存在时返回 null
 */
async function updateCategory(id, payload) {
  const conn = await getPool().getConnection();
  try {
    await conn.beginTransaction();
    const [rows] = await conn.query(
      'SELECT ' + CATEGORY_COLUMNS + ' FROM categories WHERE id = ? FOR UPDATE',
      [id]
    );
    if (!rows.length) {
      await conn.rollback();
      return null;
    }

    const current = mapCategory(rows[0]);
    const nextName = payload.name !== undefined ? payload.name : current.name;
    const nextSlug = payload.slug !== undefined ? payload.slug : current.slug;
    const nextType = payload.type !== undefined ? payload.type : current.type;
    const nextSortOrder = payload.sortOrder !== undefined ? payload.sortOrder : current.sortOrder;

    await conn.query(
      'UPDATE categories SET name = ?, slug = ?, type = ?, sort_order = ? WHERE id = ?',
      [nextName, nextSlug, nextType, nextSortOrder, id]
    );

    // 改名 → 同步引用（按名字引用，所以改名必须带着引用一起走）
    if (nextName !== current.name) {
      await conn.query('UPDATE products SET category = ? WHERE category = ?', [nextName, current.name]);
      await conn.query('UPDATE news SET category = ? WHERE category = ?', [nextName, current.name]);
    }

    await conn.commit();
    return { id: current.id, name: nextName, slug: nextSlug, type: nextType, sortOrder: nextSortOrder };
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * 删除分类（调用方负责先确认没有内容引用它）。
 *
 * @param {number} id
 * @returns {Promise<{success: boolean}>}
 */
async function deleteCategory(id) {
  await getPool().query('DELETE FROM categories WHERE id = ?', [id]);
  return { success: true };
}

/**
 * 统计某个分类名下的引用数。
 *
 * @param {string} name 分类显示名
 * @returns {Promise<{productCount: number, newsCount: number}>}
 */
async function countCategoryUsage(name) {
  const [productRows] = await getPool().query('SELECT COUNT(*) AS c FROM products WHERE category = ?', [name]);
  const [newsRows] = await getPool().query('SELECT COUNT(*) AS c FROM news WHERE category = ?', [name]);
  return {
    productCount: productRows.length ? Number(productRows[0].c) || 0 : 0,
    newsCount: newsRows.length ? Number(newsRows[0].c) || 0 : 0
  };
}

/**
 * 统计所有标签 slug 的引用次数（products.tags + news.tags 合计）。
 *
 * 实现说明：MySQL 5.7 没有 JSON_TABLE，JSON_CONTAINS 又会在遇到
 * 写坏的 JSON 时直接抛错把整个接口打挂，所以这里把 tags 列读出来
 * 在 JS 里遍历统计 —— 坏数据会被 parseTagsJson 降级成空数组，不影响整体。
 *
 * @returns {Promise<Map<string, number>>}
 */
async function loadTagUsageMap() {
  const counts = new Map();
  const [productRows] = await getPool().query('SELECT tags FROM products WHERE tags IS NOT NULL');
  const [newsRows] = await getPool().query('SELECT tags FROM news WHERE tags IS NOT NULL');

  for (const row of productRows.concat(newsRows)) {
    for (const slug of parseTagsJson(row.tags)) {
      counts.set(slug, (counts.get(slug) || 0) + 1);
    }
  }
  return counts;
}

/**
 * 列出标签（含引用次数）。
 *
 * @returns {Promise<Array<{id: number, name: string, slug: string, usageCount: number}>>}
 */
async function listTags() {
  const [rows] = await getPool().query('SELECT ' + TAG_COLUMNS + ' FROM tags ORDER BY id ASC');
  const usage = await loadTagUsageMap();
  return rows.map((row) => {
    const tag = mapTag(row);
    return {
      id: tag.id,
      name: tag.name,
      slug: tag.slug,
      usageCount: usage.get(tag.slug) || 0
    };
  });
}

/**
 * 按 id 取标签。
 *
 * @param {number} id
 * @returns {Promise<object|null>}
 */
async function getTagById(id) {
  const [rows] = await getPool().query('SELECT ' + TAG_COLUMNS + ' FROM tags WHERE id = ?', [id]);
  if (!rows.length) return null;
  return mapTag(rows[0]);
}

/**
 * 按名称查标签。
 *
 * @param {string} name
 * @returns {Promise<object|null>}
 */
async function findTagByName(name) {
  const [rows] = await getPool().query('SELECT ' + TAG_COLUMNS + ' FROM tags WHERE name = ? LIMIT 1', [name]);
  if (!rows.length) return null;
  return mapTag(rows[0]);
}

/**
 * 按 slug 查标签。
 *
 * @param {string} slug
 * @returns {Promise<object|null>}
 */
async function findTagBySlug(slug) {
  const [rows] = await getPool().query('SELECT ' + TAG_COLUMNS + ' FROM tags WHERE slug = ? LIMIT 1', [slug]);
  if (!rows.length) return null;
  return mapTag(rows[0]);
}

/**
 * 新建标签。
 *
 * @param {{name: string, slug: string}} payload
 * @returns {Promise<{id: number, slug: string}>}
 */
async function createTag(payload) {
  const [result] = await getPool().query(
    'INSERT INTO tags (name, slug) VALUES (?, ?)',
    [payload.name, payload.slug]
  );
  return { id: Number(result.insertId), slug: payload.slug };
}

/**
 * 更新标签。未提供的字段保持原值。
 *
 * 标签 slug 是内容里存的引用键 —— 改 slug **不会**自动改内容里的引用
 * （那需要扫描全库并改写 JSON）。要换 slug 请先新建标签再逐条迁移引用。
 *
 * @param {number} id
 * @param {{name?: string, slug?: string}} payload
 * @returns {Promise<object|null>}
 */
async function updateTag(id, payload) {
  const current = await getTagById(id);
  if (!current) return null;
  const nextName = payload.name !== undefined ? payload.name : current.name;
  const nextSlug = payload.slug !== undefined ? payload.slug : current.slug;
  await getPool().query('UPDATE tags SET name = ?, slug = ? WHERE id = ?', [nextName, nextSlug, id]);
  return { id: current.id, name: nextName, slug: nextSlug };
}

/**
 * 删除标签（调用方负责先确认没有内容在用）。
 *
 * @param {number} id
 * @returns {Promise<{success: boolean}>}
 */
async function deleteTag(id) {
  await getPool().query('DELETE FROM tags WHERE id = ?', [id]);
  return { success: true };
}

/**
 * 统计单个标签的引用次数。
 *
 * @param {string} slug
 * @returns {Promise<number>}
 */
async function countTagUsage(slug) {
  const usage = await loadTagUsageMap();
  return usage.get(slug) || 0;
}

/**
 * 找出给定 slug 里**不存在于 tags 表**的那些（未知标签）。
 *
 * @param {string[]} slugs
 * @returns {Promise<string[]>}
 */
async function findUnknownTagSlugs(slugs) {
  const list = dedupeStrings(slugs);
  if (!list.length) return [];
  const placeholders = list.map(() => '?').join(', ');
  const [rows] = await getPool().query(
    'SELECT slug FROM tags WHERE slug IN (' + placeholders + ')',
    list
  );
  const known = new Set(rows.map((row) => row.slug));
  return list.filter((slug) => !known.has(slug));
}

module.exports = {
  listCategories,
  getCategoryById,
  findCategoryByName,
  findCategoryBySlug,
  createCategory,
  updateCategory,
  deleteCategory,
  countCategoryUsage,
  listTags,
  getTagById,
  findTagByName,
  findTagBySlug,
  createTag,
  updateTag,
  deleteTag,
  countTagUsage,
  findUnknownTagSlugs
};
