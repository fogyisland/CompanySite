'use strict';

/**
 * 技术支持工单。
 *
 * 由 db.js 拆分而来；对外 API 统一由 db/index.js 聚合，调用方无需改动。
 */

const { getPool, query } = require('./pool');

async function getAllSupportTickets() {
  const [rows] = await getPool().query("SELECT * FROM support_tickets ORDER BY id DESC");
  return rows.map(row => ({
    id: row.id, subject: row.subject, description: row.description, userName: row.user_name,
    userEmail: row.user_email, userPhone: row.user_phone, status: row.status, priority: row.priority,
    replies: row.replies ? JSON.parse(row.replies) : [], createdAt: row.created_at, updatedAt: row.updated_at
  }));
}

async function getSupportTicket(id) {
  const [rows] = await getPool().query("SELECT * FROM support_tickets WHERE id = ?", [id]);
  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    id: row.id, subject: row.subject, description: row.description, userName: row.user_name,
    userEmail: row.user_email, userPhone: row.user_phone, status: row.status, priority: row.priority,
    replies: row.replies ? JSON.parse(row.replies) : [], createdAt: row.created_at, updatedAt: row.updated_at
  };
}

async function createSupportTicket(ticket) {
  const [result] = await getPool().query(
    "INSERT INTO support_tickets (subject, description, user_name, user_email, user_phone, status, priority, replies) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    [ticket.subject, ticket.description, ticket.userName, ticket.userEmail, ticket.userPhone, ticket.status || 'open', ticket.priority || 'normal', JSON.stringify(ticket.replies || [])]
  );
  return result.insertId;
}

async function updateSupportTicket(id, updates) {
  const fields = [];
  const values = [];
  if (updates.subject !== undefined) { fields.push("subject = ?"); values.push(updates.subject); }
  if (updates.description !== undefined) { fields.push("description = ?"); values.push(updates.description); }
  if (updates.userName !== undefined) { fields.push("user_name = ?"); values.push(updates.userName); }
  if (updates.userEmail !== undefined) { fields.push("user_email = ?"); values.push(updates.userEmail); }
  if (updates.userPhone !== undefined) { fields.push("user_phone = ?"); values.push(updates.userPhone); }
  if (updates.status !== undefined) { fields.push("status = ?"); values.push(updates.status); }
  if (updates.priority !== undefined) { fields.push("priority = ?"); values.push(updates.priority); }
  if (updates.replies !== undefined) { fields.push("replies = ?"); values.push(JSON.stringify(updates.replies)); }
  if (fields.length === 0) return;
  values.push(id);
  await getPool().query("UPDATE support_tickets SET " + fields.join(", ") + " WHERE id = ?", values);
  return getSupportTicket(id);
}

async function deleteSupportTicket(id) {
  await getPool().query("DELETE FROM support_tickets WHERE id = ?", [id]);
  return { success: true };
}

// 别名
const getSupportTicketById = getSupportTicket;

/**
 * 添加工单回复。
 *
 * 状态在同一条 UPDATE 里一起改：管理员「回复」这件事本身就是一个状态变化
 * （open → replied），分成两条 SQL 会出现「回复写进去了但状态还是 open」的中间态。
 * nextStatus 缺省时保持原状态不变（向后兼容旧的纯追加调用）。
 *
 * @param {number|string} ticketId
 * @param {{content: string, adminName?: string, isResolved?: boolean}} reply
 * @param {string} [nextStatus] 目标状态（open / replied / resolved / closed）
 * @returns {Promise<object|null>} 更新后的工单；工单不存在时返回 null
 */
async function addSupportTicketReply(ticketId, reply, nextStatus) {
  const ticket = await getSupportTicket(ticketId);
  if (!ticket) return null;
  const replies = ticket.replies || [];
  replies.push(reply);
  const status = typeof nextStatus === 'string' && nextStatus ? nextStatus : ticket.status;
  await getPool().query(
    "UPDATE support_tickets SET replies = ?, status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
    [JSON.stringify(replies), status, ticketId]
  );
  return getSupportTicket(ticketId);
}

// 更新工单状态
async function updateSupportTicketStatus(ticketId, status) {
  await getPool().query("UPDATE support_tickets SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?", [status, ticketId]);
  return getSupportTicket(ticketId);
}

module.exports = {
  getAllSupportTickets,
  getSupportTicket,
  getSupportTicketById,
  createSupportTicket,
  updateSupportTicket,
  updateSupportTicketStatus,
  deleteSupportTicket,
  addSupportTicketReply
};
