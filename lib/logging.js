'use strict';

/**
 * 文件日志：登录 / 操作 / 邮件 / 订单四类日志的写入与读取。
 *
 * 从 server.js 抽出（拆分巨型单体）。日志目录固定在项目根 logs/，
 * 首次加载时自动创建。数据库侧的 login_logs 等表不在这里。
 */

const fs = require('fs');
const path = require('path');

// 日志目录
const LOG_DIR = path.join(__dirname, '..', 'logs');
if (!fs.existsSync(LOG_DIR)) {
  fs.mkdirSync(LOG_DIR, { recursive: true });
}


// 写入登录日志
function writeLoginLog(level, ip, username, status, details = '') {
  const now = new Date();
  const timestamp = now.toLocaleString('zh-CN', { hour12: false });
  const logLine = `[${timestamp}] [${level.toUpperCase()}] IP: ${ip} | User: ${username || 'N/A'} | Status: ${status} | ${details}\n`;

  // 根据级别写入不同日志文件
  const dateStr = now.toLocaleString('zh-CN').split(' ')[0].replace(/\//g, '-');
  const logFile = path.join(LOG_DIR, `login-${dateStr}.log`);
  const alertFile = path.join(LOG_DIR, `alert-${dateStr}.log`);

  fs.appendFileSync(logFile, logLine);

  if (level === 'alert' || level === 'critical') {
    fs.appendFileSync(alertFile, logLine);
  }
}

// 写入操作日志
function writeOperationLog(action, username, details = '') {
  const now = new Date();
  const timestamp = now.toLocaleString('zh-CN', { hour12: false });
  const logLine = `[${timestamp}] User: ${username || 'N/A'} | Action: ${action} | ${details}\n`;

  const dateStr = now.toLocaleString('zh-CN').split(' ')[0].replace(/\//g, '-');
  const logFile = path.join(LOG_DIR, `operation-${dateStr}.log`);

  fs.appendFileSync(logFile, logLine);
}

// 写入邮件发送日志
function writeEmailLog(action, username, details = '', success = true) {
  const now = new Date();
  const timestamp = now.toLocaleString('zh-CN', { hour12: false });
  const status = success ? 'SUCCESS' : 'FAILED';
  const logLine = `[${timestamp}] [${status}] User: ${username || 'N/A'} | Action: ${action} | ${details}\n`;

  const dateStr = now.toLocaleString('zh-CN').split(' ')[0].replace(/\//g, '-');
  const logFile = path.join(LOG_DIR, `email-${dateStr}.log`);

  fs.appendFileSync(logFile, logLine);
}

// 写入订单跟踪日志
function writeOrderLog(orderId, action, username, details = '') {
  const now = new Date();
  const timestamp = now.toLocaleString('zh-CN', { hour12: false });
  const logLine = `[${timestamp}] Order: #${orderId} | User: ${username || 'N/A'} | Action: ${action} | ${details}\n`;

  const dateStr = now.toLocaleString('zh-CN').split(' ')[0].replace(/\//g, '-');
  const logFile = path.join(LOG_DIR, `order-${dateStr}.log`);

  fs.appendFileSync(logFile, logLine);
}

// 获取登录日志
function getLoginLogs(date) {
  const logFile = path.join(LOG_DIR, `login-${date}.log`);
  if (fs.existsSync(logFile)) {
    return fs.readFileSync(logFile, 'utf8');
  }
  return '';
}

// 根据类型获取日志
function getLogsByType(type, date) {
  const logFile = path.join(LOG_DIR, `${type}-${date}.log`);
  if (fs.existsSync(logFile)) {
    return fs.readFileSync(logFile, 'utf8');
  }
  return '';
}

// 获取所有日志文件列表
function getLogFiles() {
  const files = fs.readdirSync(LOG_DIR)
    .filter(f => f.endsWith('.log'))
    .sort()
    .reverse();
  return files;
}

// 获取指定类型的所有日志文件
function getLogFilesByType(type) {
  const files = fs.readdirSync(LOG_DIR)
    .filter(f => f.startsWith(type + '-') && f.endsWith('.log'))
    .sort()
    .reverse();
  return files;
}

module.exports = {
  LOG_DIR,
  writeLoginLog,
  writeOperationLog,
  writeEmailLog,
  writeOrderLog,
  getLoginLogs,
  getLogsByType,
  getLogFiles,
  getLogFilesByType
};
