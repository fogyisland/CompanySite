'use strict';

/**
 * 轻量输入校验原语与激活状态常量（纯函数，无 IO）。
 *
 * 从 server.js 抽出（拆分巨型单体）。
 */

// 验证MAC地址格式（48位，格式：XX:XX:XX:XX:XX:XX 或 XXXXXXXXXXXX）
function isValidMacAddress(mac) {
  if (!mac || typeof mac !== 'string') return false;
  // 支持两种格式：冒号分隔或无分隔
  const pattern = /^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$|^([0-9A-Fa-f]{12})$/;
  return pattern.test(mac);
}

// 验证邮箱格式
function isValidEmail(email) {
  if (!email || typeof email !== 'string') return false;
  const pattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  return pattern.test(email);
}

// 验证授权码格式（只允许字母和数字）
function isValidActivationCode(code) {
  if (!code || typeof code !== 'string') return false;
  // 允许字母、数字、连字符、下划线，最小6位
  const pattern = /^[a-zA-Z0-9_-]{6,32}$/;
  return pattern.test(code);
}

// 激活状态常量
const ACTIVATION_STATUS = {
  ACTIVE: 'active',
  INACTIVE: 'inactive',
  BLOCKED: 'blocked'
};

module.exports = {
  isValidMacAddress,
  isValidEmail,
  isValidActivationCode,
  ACTIVATION_STATUS
};
