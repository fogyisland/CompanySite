'use strict';

/**
 * 软件激活记录与激活校验。
 *
 * 由 db.js 拆分而来；对外 API 统一由 db/index.js 聚合，调用方无需改动。
 */

const { getPool, query } = require('./pool');
const crypto = require('crypto');

async function getAllActivations({ limit, offset } = {}) {
  // 修复 I17: 支持分页,避免 1000+ 记录时 N+1 雪崩
  const safeLimit = Math.min(500, Math.max(1, parseInt(limit) || 100));
  const safeOffset = Math.max(0, parseInt(offset) || 0);
  const [rows] = await getPool().query(
    "SELECT * FROM activations ORDER BY id DESC LIMIT ? OFFSET ?",
    [safeLimit, safeOffset]
  );
  return rows.map(row => ({
    id: row.id, userName: row.user_name, organization: row.organization, email: row.email,
    softwareName: row.software_name, macAddress: row.mac_address, installDate: row.install_date,
    activateDate: row.activate_date, expireDate: row.expire_date, activationKey: row.activation_key,
    status: row.status, createdAt: row.created_at
  }));
}

/**
 * 激活记录总条数（配合分页用）。
 *
 * @returns {Promise<number>}
 */
async function getActivationsCount() {
  const [rows] = await getPool().query("SELECT COUNT(*) AS c FROM activations");
  return Number(rows[0].c) || 0;
}

async function getActivation(id) {
  const [rows] = await getPool().query("SELECT * FROM activations WHERE id = ?", [id]);
  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    id: row.id, userName: row.user_name, organization: row.organization, email: row.email,
    softwareName: row.software_name, macAddress: row.mac_address, installDate: row.install_date,
    activateDate: row.activate_date, expireDate: row.expire_date, activationKey: row.activation_key,
    status: row.status, createdAt: row.created_at
  };
}

async function getActivationByMac(macAddress) {
  const [rows] = await getPool().query("SELECT * FROM activations WHERE mac_address = ?", [macAddress]);
  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    id: row.id, userName: row.user_name, organization: row.organization, email: row.email,
    softwareName: row.software_name, macAddress: row.mac_address, installDate: row.install_date,
    activateDate: row.activate_date, expireDate: row.expire_date, activationKey: row.activation_key,
    status: row.status, createdAt: row.created_at
  };
}

async function getActivationByEmailAndSoftware(email, softwareName) {
  const [rows] = await getPool().query("SELECT * FROM activations WHERE email = ? AND software_name = ?", [email, softwareName]);
  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    id: row.id, userName: row.user_name, organization: row.organization, email: row.email,
    softwareName: row.software_name, macAddress: row.mac_address, installDate: row.install_date,
    activateDate: row.activate_date, expireDate: row.expire_date, activationKey: row.activation_key,
    status: row.status, createdAt: row.created_at
  };
}

// 获取指定MAC和软件名的所有激活记录（可能有多条，取最大值）
async function getActivationsByMacAndSoftware(macAddress, softwareName) {
  const [rows] = await getPool().query(
    "SELECT * FROM activations WHERE mac_address = ? AND software_name = ? ORDER BY id DESC",
    [macAddress, softwareName]
  );
  return rows.map(row => ({
    id: row.id, userName: row.user_name, organization: row.organization, email: row.email,
    softwareName: row.software_name, macAddress: row.mac_address, installDate: row.install_date,
    activateDate: row.activate_date, expireDate: row.expire_date, activationKey: row.activation_key,
    status: row.status, createdAt: row.created_at
  }));
}

async function createActivation(activation) {
  // 生成激活码 — 用 crypto.randomBytes 替代 Math.random(后者 PRNG 可预测,不适合做密钥)
  const activationKey = activation.activationKey
    || 'AK' + crypto.randomBytes(8).toString('hex').toUpperCase();

  // 计算激活日期
  const activateDate = activation.activateDate || new Date().toISOString().split('T')[0];

  // 计算到期日期
  let expireDate = activation.expireDate;
  if (!expireDate && activation.durationDays) {
    const exp = new Date();
    exp.setDate(exp.getDate() + activation.durationDays);
    expireDate = exp.toISOString().split('T')[0];
  }
  expireDate = expireDate || activation.activateDate;

  const [result] = await getPool().query(
    "INSERT INTO activations (user_name, organization, email, software_name, mac_address, install_date, activate_date, expire_date, activation_key, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [activation.userName, activation.organization, activation.email, activation.softwareName,
     activation.macAddress, activation.installDate, activateDate, expireDate,
     activationKey, activation.status || 'active']
  );

  // 返回完整的激活对象
  return {
    id: result.insertId,
    userName: activation.userName,
    organization: activation.organization,
    email: activation.email,
    softwareName: activation.softwareName,
    macAddress: activation.macAddress,
    installDate: activation.installDate,
    activateDate: activateDate,
    expireDate: expireDate,
    activationKey: activationKey,
    status: activation.status || 'active'
  };
}

async function updateActivation(id, updates) {
  const fields = [];
  const values = [];
  if (updates.userName !== undefined) { fields.push("user_name = ?"); values.push(updates.userName); }
  if (updates.organization !== undefined) { fields.push("organization = ?"); values.push(updates.organization); }
  if (updates.email !== undefined) { fields.push("email = ?"); values.push(updates.email); }
  if (updates.softwareName !== undefined) { fields.push("software_name = ?"); values.push(updates.softwareName); }
  if (updates.macAddress !== undefined) { fields.push("mac_address = ?"); values.push(updates.macAddress); }
  if (updates.installDate !== undefined) { fields.push("install_date = ?"); values.push(updates.installDate); }
  if (updates.activateDate !== undefined) { fields.push("activate_date = ?"); values.push(updates.activateDate); }
  if (updates.expireDate !== undefined) { fields.push("expire_date = ?"); values.push(updates.expireDate); }
  if (updates.activationKey !== undefined) { fields.push("activation_key = ?"); values.push(updates.activationKey); }
  if (updates.status !== undefined) { fields.push("status = ?"); values.push(updates.status); }
  if (fields.length === 0) return;
  values.push(id);
  await getPool().query("UPDATE activations SET " + fields.join(", ") + " WHERE id = ?", values);
  return getActivation(id);
}

async function deleteActivation(id) {
  await getPool().query("DELETE FROM activations WHERE id = ?", [id]);
  return { success: true };
}

// Mac地址检查
async function checkMacAddressRegistration(macAddress, softwareName) {
  let sql = "SELECT * FROM activations WHERE mac_address = ?";
  const params = [macAddress];
  if (softwareName) {
    sql += " AND software_name = ?";
    params.push(softwareName);
  }
  const [rows] = await getPool().query(sql, params);
  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    id: row.id, userName: row.user_name, organization: row.organization, email: row.email,
    softwareName: row.software_name, macAddress: row.mac_address, installDate: row.install_date,
    activateDate: row.activate_date, expireDate: row.expire_date, activationKey: row.activation_key,
    status: row.status, createdAt: row.created_at
  };
}

// 检查激活
async function checkActivation(softwareName, email, macAddress) {
  if (macAddress) {
    const [rows] = await getPool().query("SELECT * FROM activations WHERE mac_address = ?", [macAddress]);
    if (rows.length === 0) return null;
    const row = rows[0];
    return {
      id: row.id, userName: row.user_name, organization: row.organization, email: row.email,
      softwareName: row.software_name, macAddress: row.mac_address, installDate: row.install_date,
      activateDate: row.activate_date, expireDate: row.expire_date, activationKey: row.activation_key,
      status: row.status, createdAt: row.created_at
    };
  }
  if (email && softwareName) {
    const [rows] = await getPool().query("SELECT * FROM activations WHERE email = ? AND software_name = ?", [email, softwareName]);
    if (rows.length === 0) return null;
    const row = rows[0];
    return {
      id: row.id, userName: row.user_name, organization: row.organization, email: row.email,
      softwareName: row.software_name, macAddress: row.mac_address, installDate: row.install_date,
      activateDate: row.activate_date, expireDate: row.expire_date, activationKey: row.activation_key,
      status: row.status, createdAt: row.created_at
    };
  }
  return null;
}

// 更新激活状态
async function updateActivationStatus(id, status) {
  await getPool().query("UPDATE activations SET status = ? WHERE id = ?", [status, id]);
  return getActivation(id);
}

module.exports = {
  getAllActivations,
  getActivationsCount,
  getActivation,
  getActivationByMac,
  getActivationByEmailAndSoftware,
  getActivationsByMacAndSoftware,
  createActivation,
  updateActivation,
  updateActivationStatus,
  deleteActivation,
  checkActivation,
  checkMacAddressRegistration
};
