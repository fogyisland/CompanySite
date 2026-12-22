'use strict';

/**
 * FAQ 增删改查。
 *
 * 由 db.js 拆分而来；对外 API 统一由 db/index.js 聚合，调用方无需改动。
 */

const { getPool, query } = require('./pool');

async function getAllFaqs() {
  const [rows] = await getPool().query("SELECT * FROM faqs ORDER BY sort_order, id");
  return rows.map(row => ({
    id: row.id, question: row.question, answer: row.answer, sortOrder: row.sort_order,
    createdAt: row.created_at, updatedAt: row.updated_at
  }));
}

async function getFaq(id) {
  const [rows] = await getPool().query("SELECT * FROM faqs WHERE id = ?", [id]);
  if (rows.length === 0) return null;
  const row = rows[0];
  return { id: row.id, question: row.question, answer: row.answer, sortOrder: row.sort_order, createdAt: row.created_at, updatedAt: row.updated_at };
}

async function createFaq(faq) {
  const [result] = await getPool().query("INSERT INTO faqs (question, answer, sort_order) VALUES (?, ?, ?)", [faq.question, faq.answer, faq.sortOrder || 0]);
  return result.insertId;
}

async function updateFaq(id, faq) {
  await getPool().query("UPDATE faqs SET question=?, answer=?, sort_order=? WHERE id=?", [faq.question, faq.answer, faq.sortOrder || 0, id]);
  return getFaq(id);
}

async function deleteFaq(id) {
  await getPool().query("DELETE FROM faqs WHERE id = ?", [id]);
  return { success: true };
}

// 别名
const getFaqById = getFaq;

const addFaq = createFaq;

module.exports = {
  getAllFaqs,
  getFaq,
  getFaqById,
  addFaq,
  createFaq,
  updateFaq,
  deleteFaq
};
