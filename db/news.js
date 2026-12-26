'use strict';

/**
 * 动态（公告 / 公司动态）。
 *
 * 由 db.js 拆分而来；对外 API 统一由 db/index.js 聚合，调用方无需改动。
 *
 * tags 列（2026-12-26 新增）：
 *   - 存 JSON 数组，元素是**标签的 slug**（不是 name）。
 *   - 读取时统一归一化成字符串数组；列里存了坏 JSON 时降级成空数组，
 *     绝不让一个坏字段把整个列表接口打成 500。
 *   - 写入时：调用方没带 tags → 这一列不参与 UPDATE，原值保持不变；
 *     带了（哪怕是空数组 []）→ 覆盖成新值（[] = 清空标签）。
 */

const { getPool, query } = require('./pool');
const { parseTagsJson, serializeTags } = require('../lib/taxonomy-policy');

// === News 模块（公告/公司动态） ===

/**
 * 数据库行 → 对外结构（tags 归一化成字符串数组）。
 *
 * @param {object} row
 * @returns {object}
 */
function mapNewsRow(row) {
  if (!row) return row;
  return Object.assign({}, row, { tags: parseTagsJson(row.tags) });
}

async function getAllNews() {
  // 草稿 published_at 为 NULL：MySQL 默认 NULL 在 DESC 时排到最后，
  // 管理员编辑草稿时永远找不到。用 COALESCE(published_at, updated_at)
  // 让草稿按最后编辑时间倒序出现在列表顶部。
  const [rows] = await getPool().query(
    'SELECT * FROM news ORDER BY is_pinned DESC, COALESCE(published_at, updated_at) DESC, sort_order DESC, id DESC'
  );
  return rows.map(mapNewsRow);
}

async function getNews(id) {
  const [rows] = await getPool().query('SELECT * FROM news WHERE id = ?', [id]);
  return rows[0] ? mapNewsRow(rows[0]) : null;
}

async function getNewsBySlug(slug) {
  const [rows] = await getPool().query('SELECT * FROM news WHERE slug = ?', [slug]);
  return rows[0] ? mapNewsRow(rows[0]) : null;
}

async function getPublishedNews({ category, page = 1, pageSize = 12 } = {}) {
  const offset = (page - 1) * pageSize;
  let sql = 'SELECT id, title, slug, excerpt, cover_image, category, tags, is_pinned, status, view_count, published_at, sort_order, created_at FROM news WHERE status = ?';
  const params = ['published'];
  if (category) {
    sql += ' AND category = ?';
    params.push(category);
  }
  sql += ' ORDER BY is_pinned DESC, published_at DESC, sort_order DESC, id DESC LIMIT ? OFFSET ?';
  params.push(pageSize, offset);
  const [rows] = await getPool().query(sql, params);
  return rows.map(mapNewsRow);
}

async function createNews(data) {
  const { title, slug, excerpt, contentHtml, coverImage, category, isPinned = false, sortOrder = 0 } = data;
  const [result] = await getPool().query(
    'INSERT INTO news (title, slug, excerpt, content_html, cover_image, category, is_pinned, sort_order, tags) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [title, slug, excerpt, contentHtml, coverImage, category, isPinned ? 1 : 0, sortOrder,
      // 没传 tags 就留 NULL，不写死成 []。
      data.tags !== undefined ? serializeTags(data.tags) : null]
  );
  return { id: result.insertId };
}

async function updateNews(id, data) {
  const { title, slug, excerpt, contentHtml, coverImage, category, isPinned, sortOrder } = data;
  const sets = [
    'title = ?', 'slug = ?', 'excerpt = ?', 'content_html = ?',
    'cover_image = ?', 'category = ?', 'is_pinned = ?', 'sort_order = ?'
  ];
  const values = [title, slug, excerpt, contentHtml, coverImage, category, isPinned ? 1 : 0, sortOrder];
  // tags 没带就不写这一列 → 原值保持不变（老调用方不会带 tags 字段）。
  if (data.tags !== undefined) {
    sets.push('tags = ?');
    values.push(serializeTags(data.tags));
  }
  values.push(id);
  await getPool().query('UPDATE news SET ' + sets.join(', ') + ' WHERE id = ?', values);
  return { ok: true };
}

async function deleteNews(id) {
  await getPool().query('DELETE FROM news WHERE id = ?', [id]);
  return { ok: true };
}

async function publishNews(id) {
  // 首次发布设置 published_at = NOW()；已发布则保持原值
  await getPool().query(
    'UPDATE news SET status = ?, published_at = COALESCE(published_at, NOW()) WHERE id = ?',
    ['published', id]
  );
  return { ok: true };
}

async function unpublishNews(id) {
  // 撤稿：status=draft，**保留** published_at
  await getPool().query('UPDATE news SET status = ? WHERE id = ?', ['draft', id]);
  return { ok: true };
}

async function incrementNewsView(id) {
  // 原子自增
  await getPool().query('UPDATE news SET view_count = view_count + 1 WHERE id = ? AND status = ?', [id, 'published']);
  return { ok: true };
}

module.exports = {
  getAllNews,
  getNews,
  getNewsBySlug,
  getPublishedNews,
  createNews,
  updateNews,
  deleteNews,
  publishNews,
  unpublishNews,
  incrementNewsView
};
