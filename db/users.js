'use strict';

/**
 * 用户 CRUD、登录验证、邮箱验证。
 *
 * 由 db.js 拆分而来；对外 API 统一由 db/index.js 聚合，调用方无需改动。
 */

const { getPool, query } = require('./pool');
const bcrypt = require('bcrypt');

// bcrypt cost：2026 年 OWASP 推荐 12+，cost 10 离线破解成本过低。
const SALT_ROUNDS = 12;

/**
 * 校验登录凭据。
 *
 * 登录标识是邮箱：含 @ 的输入按 email 查询。
 * 用户名分支只为「历史上从未设置过邮箱」的存量账号保留；
 * 「已绑定邮箱的账号不允许用用户名登录」这条策略在路由层执行
 * （routes/auth.js），因为那里才能给用户明确提示。
 */
async function verifyLogin(identifier, password) {
  const loginId = String(identifier || '').trim();
  const sql = loginId.includes('@')
    ? "SELECT id, username, password, is_admin, email, email_verified FROM users WHERE email = ?"
    : "SELECT id, username, password, is_admin, email, email_verified FROM users WHERE username = ?";
  const [rows] = await getPool().query(sql, [loginId]);
  if (rows.length === 0) return null;
  const match = await bcrypt.compare(password, rows[0].password);
  if (!match) return null;
  // 修复 I3: 改用白名单显式 return,避免 destructure spread 模式意外暴露新增列(如未来加 password_reset_token)
  const u = rows[0];
  return {
    id: u.id,
    username: u.username,
    is_admin: u.is_admin,
    email: u.email,
    email_verified: u.email_verified
  };
}

async function getAllUsers() {
  const [rows] = await getPool().query("SELECT * FROM users ORDER BY id DESC");
  return rows.map(row => ({
    id: row.id, username: row.username, email: row.email,
    phone: row.phone, realName: row.real_name, company: row.company_name, createdAt: row.created_at
  }));
}

async function getUser(id) {
  const [rows] = await getPool().query("SELECT * FROM users WHERE id = ?", [id]);
  if (rows.length === 0) return null;
  const row = rows[0];
  return { id: row.id, username: row.username, email: row.email, phone: row.phone, realName: row.real_name, company: row.company_name, createdAt: row.created_at, isAdmin: Boolean(row.is_admin) };
}

async function getUserByUsername(username) {
  const [rows] = await getPool().query("SELECT * FROM users WHERE username = ?", [username]);
  if (rows.length === 0) return null;
  const row = rows[0];
  // isAdmin 一并带出来 —— Init 向导要靠它区分「重名的是管理员（幂等重跑）」
  // 与「重名的是普通用户（真冲突）」。
  return { id: row.id, username: row.username, email: row.email, phone: row.phone, realName: row.real_name, company: row.company_name, createdAt: row.created_at, isAdmin: Boolean(row.is_admin) };
}

async function createUser(user) {
  const hash = await bcrypt.hash(user.password, SALT_ROUNDS);
  const [result] = await getPool().query(
    `INSERT INTO users (username, password, email, phone, real_name, company_name, is_admin, email_verified, email_verify_token, email_verify_expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      user.username, hash, user.email, user.phone, user.realName, user.company,
      user.isAdmin ? 1 : 0,
      user.emailVerified !== undefined ? user.emailVerified : 0,
      user.emailVerifyToken || null,
      user.emailVerifyExpiresAt || null
    ]
  );
  return result.insertId;
}

/**
 * 更新用户（**部分更新**：只写调用方显式提供的字段）。
 *
 * 以前是整行覆盖 UPDATE：只传 { password } 时 username 等列会被写成 NULL，
 * 触发 "Column 'username' cannot be null"，用户中心改密码 / 忘记密码全部失败。
 * 现在只拼出真正要改的列，未提供的字段保持原值。
 */
async function updateUser(id, user) {
  const fields = [];
  const values = [];

  if (user.username !== undefined) { fields.push('username = ?'); values.push(user.username); }
  if (user.password !== undefined) {
    let hash = user.password;
    // 明文密码（不是 bcrypt hash）先加密
    if (hash && !String(hash).startsWith('$2')) {
      hash = await bcrypt.hash(hash, SALT_ROUNDS);
    }
    fields.push('password = ?'); values.push(hash);
  }
  if (user.email !== undefined) { fields.push('email = ?'); values.push(user.email); }
  if (user.phone !== undefined) { fields.push('phone = ?'); values.push(user.phone); }
  if (user.realName !== undefined) { fields.push('real_name = ?'); values.push(user.realName); }
  if (user.company !== undefined) { fields.push('company_name = ?'); values.push(user.company); }

  if (fields.length === 0) return getUser(id);

  values.push(id);
  await getPool().query(`UPDATE users SET ${fields.join(', ')} WHERE id = ?`, values);
  return getUser(id);
}

async function deleteUser(id) {
  await getPool().query("DELETE FROM users WHERE id = ?", [id]);
  return { success: true };
}

async function setUserAdmin(id, isAdmin) {
  await getPool().query("UPDATE users SET is_admin = ? WHERE id = ?", [isAdmin ? 1 : 0, id]);
  return getUser(id);
}

async function getUserByEmailVerifyToken(token) {
  const [rows] = await getPool().query(
    "SELECT id, email_verify_expires_at FROM users WHERE email_verify_token = ?",
    [token]
  );
  if (rows.length === 0) return null;
  return { id: rows[0].id, emailVerifyExpiresAt: rows[0].email_verify_expires_at };
}

async function markUserEmailVerified(userId) {
  await getPool().query(
    "UPDATE users SET email_verified = 1, email_verify_token = NULL, email_verify_expires_at = NULL WHERE id = ?",
    [userId]
  );
  return { success: true };
}

async function getUserById(id) { return getUser(id); }

async function addUser(user) { const id = await createUser(user); return id; }

async function getUserByEmail(email) {
  const [rows] = await getPool().query("SELECT * FROM users WHERE email = ?", [email]);
  if (rows.length === 0) return null;
  const row = rows[0];
  return { id: row.id, username: row.username, email: row.email, phone: row.phone, realName: row.real_name, company: row.company_name, createdAt: row.created_at };
}

module.exports = {
  verifyLogin,
  getAllUsers,
  getUser,
  getUserById,
  getUserByUsername,
  getUserByEmail,
  createUser,
  addUser,
  updateUser,
  deleteUser,
  setUserAdmin,
  getUserByEmailVerifyToken,
  markUserEmailVerified
};
