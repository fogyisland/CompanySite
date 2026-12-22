'use strict';

/**
 * 产品文档。
 *
 * 由 db.js 拆分而来；对外 API 统一由 db/index.js 聚合，调用方无需改动。
 */

const { getPool, query } = require('./pool');

// Admin: list all docs for a product (including drafts)
async function listProductDocsByProduct(productId) {
  const [rows] = await getPool().query(
    'SELECT id, product_id, title, slug, excerpt, sort_order, status, author_username, created_at, updated_at, published_at FROM product_docs WHERE product_id = ? ORDER BY sort_order ASC, id ASC',
    [productId]
  );
  return rows;
}

// Admin: get a single doc by id (any status)
async function getProductDocById(id) {
  const [rows] = await getPool().query('SELECT * FROM product_docs WHERE id = ? LIMIT 1', [id]);
  return rows.length ? rows[0] : null;
}

// Admin: create a new doc (status starts as 'draft')
async function createProductDoc(data) {
  const [result] = await getPool().query(
    `INSERT INTO product_docs (product_id, title, slug, content_html, excerpt, sort_order, status, author_username)
     VALUES (?, ?, ?, ?, ?, ?, 'draft', ?)`,
    [
      data.product_id,
      data.title,
      data.slug,
      data.content_html,
      data.excerpt || null,
      data.sort_order || 0,
      data.author_username || null
    ]
  );
  return { insertId: result.insertId, affectedRows: result.affectedRows };
}

// Admin: update content fields (does not change status/published_at)
async function updateProductDoc(id, data) {
  const [result] = await getPool().query(
    `UPDATE product_docs SET title = ?, slug = ?, content_html = ?, excerpt = ?, sort_order = ? WHERE id = ?`,
    [data.title, data.slug, data.content_html, data.excerpt || null, data.sort_order || 0, id]
  );
  return { affectedRows: result.affectedRows };
}

// Admin: hard delete a doc
async function deleteProductDoc(id) {
  const [result] = await getPool().query('DELETE FROM product_docs WHERE id = ?', [id]);
  return { affectedRows: result.affectedRows };
}

// Admin: publish (draft -> published), stamps published_at = NOW()
async function publishProductDoc(id) {
  const [result] = await getPool().query(
    "UPDATE product_docs SET status = 'published', published_at = NOW() WHERE id = ? AND status = 'draft'",
    [id]
  );
  return { affectedRows: result.affectedRows };
}

// Admin: unpublish (any status -> draft), clears published_at
async function unpublishProductDoc(id) {
  const [result] = await getPool().query(
    "UPDATE product_docs SET status = 'draft', published_at = NULL WHERE id = ?",
    [id]
  );
  return { affectedRows: result.affectedRows };
}

// Public: list only published docs for a product, safe fields only (no status, no author)
async function listPublishedProductDocs(productId) {
  const [rows] = await getPool().query(
    "SELECT id, slug, title, excerpt, published_at FROM product_docs WHERE product_id = ? AND status = 'published' ORDER BY sort_order ASC, published_at DESC",
    [productId]
  );
  return rows;
}

// Public: resolve product by short_name and return the published doc (or null)
async function getPublishedProductDoc(productSlug, docSlug) {
  const [rows] = await getPool().query(
    `SELECT d.id, d.slug, d.title, d.content_html, d.excerpt, d.published_at
     FROM product_docs d
     INNER JOIN products p ON p.id = d.product_id
     WHERE p.short_name = ? AND d.slug = ? AND d.status = 'published' AND p.status = 1
     LIMIT 1`,
    [productSlug, docSlug]
  );
  return rows.length ? rows[0] : null;
}

module.exports = {
  listProductDocsByProduct,
  getProductDocById,
  createProductDoc,
  updateProductDoc,
  deleteProductDoc,
  publishProductDoc,
  unpublishProductDoc,
  listPublishedProductDocs,
  getPublishedProductDoc
};
