'use strict';

/**
 * 安装记录与剩余天数计算。
 *
 * 由 db.js 拆分而来；对外 API 统一由 db/index.js 聚合，调用方无需改动。
 */

const { getPool, query } = require('./pool');

function computeRemainingDays(expireDateStr) {
  if (!expireDateStr) return null;
  const d = new Date(expireDateStr);
  if (isNaN(d.getTime())) return null;
  return Math.ceil((d.getTime() - Date.now()) / (24 * 60 * 60 * 1000));
}

/**
 * 安装记录列表（支持分页 + 关键词过滤）。
 *
 * 分页参数 limit/offset 与关键词 keyword 由路由解析后传入；
 * 不传 limit 时返回全部（保持旧调用方行为）。
 *
 * @param {{limit?: number, offset?: number, keyword?: string}} [options]
 * @returns {Promise<object[]>}
 */
async function getAllInstallations(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const hasLimit = Number.isInteger(opts.limit) && opts.limit > 0;
  const hasOffset = Number.isInteger(opts.offset) && opts.offset > 0;
  const keyword = typeof opts.keyword === 'string' ? opts.keyword.trim() : '';

  let sql = "SELECT * FROM installations";
  const params = [];

  if (keyword) {
    // 与后台页面的搜索框字段保持一致：软件名 / 用户名 / 邮箱 / 组织
    sql += " WHERE (software_name LIKE ? OR user_name LIKE ? OR user_email LIKE ? OR organization LIKE ?)";
    const like = `%${keyword}%`;
    params.push(like, like, like, like);
  }

  sql += " ORDER BY id DESC";

  if (hasLimit || hasOffset) {
    sql += " LIMIT ? OFFSET ?";
    params.push(hasLimit ? opts.limit : 100, hasOffset ? opts.offset : 0);
  }

  const [rows] = await getPool().query(sql, params);
  return rows.map(row => {
    const remainingDays = computeRemainingDays(row.expire_date);
    return {
      id: row.id, softwareName: row.software_name, softwareVersion: row.software_version,
      userName: row.user_name, userEmail: row.user_email, organization: row.organization,
      macAddress: row.mac_address, installDate: row.install_date, expireDate: row.expire_date,
      status: row.status, createdAt: row.created_at, remainingDays: remainingDays
    };
  });
}

/**
 * 安装记录总数（配合分页使用；传 keyword 时统计的是过滤后的条数）。
 *
 * @param {{keyword?: string}} [options]
 * @returns {Promise<number>}
 */
async function countInstallations(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const keyword = typeof opts.keyword === 'string' ? opts.keyword.trim() : '';

  let sql = "SELECT COUNT(*) AS total FROM installations";
  const params = [];
  if (keyword) {
    sql += " WHERE (software_name LIKE ? OR user_name LIKE ? OR user_email LIKE ? OR organization LIKE ?)";
    const like = `%${keyword}%`;
    params.push(like, like, like, like);
  }

  const [rows] = await getPool().query(sql, params);
  return rows.length > 0 ? Number(rows[0].total) : 0;
}

async function getInstallation(id) {
  const [rows] = await getPool().query("SELECT * FROM installations WHERE id = ?", [id]);
  if (rows.length === 0) return null;
  const row = rows[0];
  const remainingDays = computeRemainingDays(row.expire_date);
  return {
    id: row.id, softwareName: row.software_name, softwareVersion: row.software_version,
    userName: row.user_name, userEmail: row.user_email, organization: row.organization,
    macAddress: row.mac_address, installDate: row.install_date, expireDate: row.expire_date,
    status: row.status, createdAt: row.created_at, remainingDays: remainingDays
  };
}

async function getInstallationByMac(macAddress) {
  const [rows] = await getPool().query("SELECT * FROM installations WHERE mac_address = ?", [macAddress]);
  if (rows.length === 0) return null;
  const row = rows[0];
  const remainingDays = computeRemainingDays(row.expire_date);
  return {
    id: row.id, softwareName: row.software_name, softwareVersion: row.software_version,
    userName: row.user_name, userEmail: row.user_email, organization: row.organization,
    macAddress: row.mac_address, installDate: row.install_date, expireDate: row.expire_date,
    status: row.status, createdAt: row.created_at, remainingDays: remainingDays
  };
}

async function getInstallationByEmailAndSoftware(email, softwareName) {
  const [rows] = await getPool().query("SELECT * FROM installations WHERE user_email = ? AND software_name = ?", [email, softwareName]);
  if (rows.length === 0) return null;
  const row = rows[0];
  const remainingDays = computeRemainingDays(row.expire_date);
  return {
    id: row.id, softwareName: row.software_name, softwareVersion: row.software_version,
    userName: row.user_name, userEmail: row.user_email, organization: row.organization,
    macAddress: row.mac_address, installDate: row.install_date, expireDate: row.expire_date,
    status: row.status, createdAt: row.created_at, remainingDays: remainingDays
  };
}

async function getInstallationByMacAndSoftware(macAddress, softwareName) {
  const [rows] = await getPool().query("SELECT * FROM installations WHERE mac_address = ? AND software_name = ?", [macAddress, softwareName]);
  if (rows.length === 0) return null;
  const row = rows[0];
  const remainingDays = computeRemainingDays(row.expire_date);
  return {
    id: row.id, softwareName: row.software_name, softwareVersion: row.software_version,
    userName: row.user_name, userEmail: row.user_email, organization: row.organization,
    macAddress: row.mac_address, installDate: row.install_date, expireDate: row.expire_date,
    status: row.status, createdAt: row.created_at, remainingDays: remainingDays
  };
}

async function createInstallation(installation) {
  // 计算安装日期和到期日期
  const installDate = installation.installDate || new Date().toISOString().split('T')[0];
  let expireDate = installation.expireDate;
  if (!expireDate) {
    // installations 固定30天试用期
    const exp = new Date();
    exp.setDate(exp.getDate() + 30);
    expireDate = exp.toISOString().split('T')[0];
  }

  const [result] = await getPool().query(
    "INSERT INTO installations (software_name, software_short_name, software_version, user_name, user_email, organization, mac_address, install_date, expire_date, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [installation.softwareName, installation.softwareShortName || '', installation.softwareVersion, installation.userName, installation.userEmail,
     installation.organization, installation.macAddress, installDate, expireDate, installation.status || 'active']
  );

  // 返回完整的安装对象
  return {
    id: result.insertId,
    softwareName: installation.softwareName,
    softwareShortName: installation.softwareShortName || '',
    softwareVersion: installation.softwareVersion,
    userName: installation.userName,
    userEmail: installation.userEmail,
    organization: installation.organization,
    macAddress: installation.macAddress,
    installDate: installDate,
    expireDate: expireDate,
    status: installation.status || 'active'
  };
}

async function updateInstallation(id, updates) {
  const fields = [];
  const values = [];
  if (updates.softwareName !== undefined) { fields.push("software_name = ?"); values.push(updates.softwareName); }
  if (updates.softwareVersion !== undefined) { fields.push("software_version = ?"); values.push(updates.softwareVersion); }
  if (updates.userName !== undefined) { fields.push("user_name = ?"); values.push(updates.userName); }
  if (updates.userEmail !== undefined) { fields.push("user_email = ?"); values.push(updates.userEmail); }
  if (updates.organization !== undefined) { fields.push("organization = ?"); values.push(updates.organization); }
  if (updates.macAddress !== undefined) { fields.push("mac_address = ?"); values.push(updates.macAddress); }
  if (updates.installDate !== undefined) { fields.push("install_date = ?"); values.push(updates.installDate); }
  if (updates.expireDate !== undefined) { fields.push("expire_date = ?"); values.push(updates.expireDate); }
  if (updates.status !== undefined) { fields.push("status = ?"); values.push(updates.status); }
  if (fields.length === 0) return;
  values.push(id);
  await getPool().query("UPDATE installations SET " + fields.join(", ") + " WHERE id = ?", values);
  return getInstallation(id);
}

async function deleteInstallation(id) {
  await getPool().query("DELETE FROM installations WHERE id = ?", [id]);
  return { success: true };
}

// 获取现有安装
async function getExistingInstallation(softwareName, email) {
  const [rows] = await getPool().query("SELECT * FROM installations WHERE software_name = ? AND user_email = ?", [softwareName, email]);
  if (rows.length === 0) return null;
  const row = rows[0];
  const remainingDays = computeRemainingDays(row.expire_date);
  return {
    id: row.id, softwareName: row.software_name, softwareVersion: row.software_version,
    userName: row.user_name, userEmail: row.user_email, organization: row.organization,
    macAddress: row.mac_address, installDate: row.install_date, expireDate: row.expire_date,
    status: row.status, createdAt: row.created_at, remainingDays: remainingDays
  };
}

module.exports = {
  getAllInstallations,
  countInstallations,
  getInstallation,
  getInstallationByMac,
  getInstallationByMacAndSoftware,
  getInstallationByEmailAndSoftware,
  getExistingInstallation,
  createInstallation,
  updateInstallation,
  deleteInstallation
};
