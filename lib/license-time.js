'use strict';

/**
 * 授权时长解析与过期日计算（纯函数，无 IO）。
 *
 * 从 server.js 抽出（拆分巨型单体）。
 */

// 解析授权期限，返回天数
function parseDurationToDays(duration) {
  if (!duration) return 365; // 默认1年

  const durationStr = duration.toLowerCase().trim();

  if (durationStr.includes('永久') || durationStr.includes('终身')) {
    return 365 * 100; // 永久授权设为100年
  }

  // 匹配 "X天"
  const dayMatch = durationStr.match(/(\d+)\s*天/);
  if (dayMatch) return parseInt(dayMatch[1]);

  // 匹配 "X个月"
  const monthMatch = durationStr.match(/(\d+)\s*个月?/);
  if (monthMatch) return parseInt(monthMatch[1]) * 31;

  // 匹配 "X年"
  const yearMatch = durationStr.match(/(\d+)\s*年/);
  if (yearMatch) return parseInt(yearMatch[1]) * 365;

  // 匹配 "X周"
  const weekMatch = durationStr.match(/(\d+)\s*周/);
  if (weekMatch) return parseInt(weekMatch[1]) * 7;

  return 365; // 默认1年
}

// 滑动窗口过期日期计算
// 核心原则：未过期则累加，已过期则从今天开始计算
function calculateSlidingWindowExpiry(currentExpireDate, purchasedDays, today = new Date()) {
  const todayEnd = new Date(Date.UTC(today.getFullYear(), today.getMonth(), today.getDate(), 23, 59, 59));
  let currentExpireEnd = null;

  if (currentExpireDate) {
    const d = new Date(currentExpireDate);
    currentExpireEnd = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59));
  }

  let expireDate;
  let isRenewal = false;

  if (currentExpireEnd && currentExpireEnd.getTime() >= todayEnd.getTime()) {
    // 有效期未过：从当前到期日累加购买时长
    expireDate = new Date(currentExpireEnd.getTime() + purchasedDays * 24 * 60 * 60 * 1000);
    isRenewal = true;
  } else {
    // 有效期已过或无记录：从今天 23:59:59 计算
    expireDate = new Date(todayEnd.getTime() + purchasedDays * 24 * 60 * 60 * 1000);
  }

  return { expireDate, isRenewal };
}

module.exports = {
  parseDurationToDays,
  calculateSlidingWindowExpiry
};
