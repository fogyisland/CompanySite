'use strict';

/**
 * 系统设置（key/value）。
 *
 * 由 db.js 拆分而来；对外 API 统一由 db/index.js 聚合，调用方无需改动。
 */

const { getPool, query } = require('./pool');

async function getAllSystemSettings() {
  const [rows] = await getPool().query('SELECT setting_key, setting_value FROM system_settings');
  const map = {};
  for (const r of rows) map[r.setting_key] = r.setting_value;
  return map;
}

async function getSystemSetting(key) {
  const [rows] = await getPool().query('SELECT setting_value FROM system_settings WHERE setting_key = ? LIMIT 1', [key]);
  return rows.length ? rows[0].setting_value : null;
}

async function setSystemSetting(key, value, username) {
  // 用 upsert 而不是纯 UPDATE。
  //
  // 纯 UPDATE 在「这一行还不存在」时会命中 0 行 —— 接口照回成功，
  // 但值根本没落库（主题切换就是这种表现：点了没反应，下次打开又变回去）。
  // 行可能不存在的原因：老库没播种过、或被人删过。
  //
  // 不用 VALUES()/别名两种 8.0 写法 —— 项目在 MySQL 5.7 上跑，
  // 这里用「重复列显式给值」的写法，5.7 与 8.x 行为一致。
  const [result] = await getPool().query(
    `INSERT INTO system_settings (setting_key, setting_value, updated_by) VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE setting_value = ?, updated_by = ?`,
    [key, value, username || 'system', value, username || 'system']
  );
  return { affectedRows: result.affectedRows };
}

module.exports = {
  getAllSystemSettings,
  getSystemSetting,
  setSystemSetting
};
