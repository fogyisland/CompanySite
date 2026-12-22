'use strict';

/**
 * 订单、订单项、激活码、用户软件状态与到期处理。
 *
 * 由 db.js 拆分而来；对外 API 统一由 db/index.js 聚合，调用方无需改动。
 */

const { getPool, query } = require('./pool');

async function getAllOrders() {
  const [rows] = await getPool().query("SELECT * FROM orders ORDER BY id DESC");
  return rows.map(row => ({
    id: row.id, userId: row.user_id, items: row.items ? JSON.parse(row.items) : [],
    totalAmount: row.total_amount, status: row.status, verificationCode: row.verification_code,
    activationCodes: row.activation_codes, orderNumber: row.order_number,
    isActivated: row.is_activated === 1, isArchived: row.is_archived === 1,
    paymentMethod: row.payment_method, paypalOrderId: row.paypal_order_id,
    createdAt: row.created_at, paidAt: row.paid_at
  }));
}

async function getOrder(id) {
  const [rows] = await getPool().query("SELECT * FROM orders WHERE id = ?", [id]);
  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    id: row.id, userId: row.user_id, items: row.items ? JSON.parse(row.items) : [],
    totalAmount: row.total_amount, status: row.status, verificationCode: row.verification_code,
    activationCodes: row.activation_codes, orderNumber: row.order_number,
    isActivated: row.is_activated === 1, isArchived: row.is_archived === 1,
    paymentMethod: row.payment_method, paypalOrderId: row.paypal_order_id,
    createdAt: row.created_at, paidAt: row.paid_at
  };
}

async function getOrderByNumber(orderNumber) {
  const [rows] = await getPool().query("SELECT * FROM orders WHERE order_number = ?", [orderNumber]);
  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    id: row.id, userId: row.user_id, items: row.items ? JSON.parse(row.items) : [],
    totalAmount: row.total_amount, status: row.status, verificationCode: row.verification_code,
    activationCodes: row.activation_codes, orderNumber: row.order_number,
    isActivated: row.is_activated === 1, isArchived: row.is_archived === 1,
    paymentMethod: row.payment_method, paypalOrderId: row.paypal_order_id,
    createdAt: row.created_at, paidAt: row.paid_at
  };
}

async function createOrder(order) {
  const orderNumber = order.orderNumber || (
    'BL' + new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14) +
    Math.random().toString(36).slice(2, 9).toUpperCase()
  );

  const [result] = await getPool().query(
    `INSERT INTO orders (user_id, total_amount, status, payment_method, order_number, is_archived)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [order.userId, order.totalAmount, order.status || 'pending',
     order.paymentMethod || 'bank_transfer', orderNumber, 0]
  );
  const orderId = result.insertId;

  // 写 order_items
  if (Array.isArray(order.items)) {
    for (const item of order.items) {
      await getPool().query(
        `INSERT INTO order_items (order_id, product_id, product_name, product_short_name, price, quantity, duration_days)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [orderId, item.productId, item.productName, item.productShortName || '',
         item.price, item.quantity || 1, item.durationDays || 365]
      );
    }
  }

  return { id: orderId, orderNumber };
}

async function updateOrder(id, order) {
  await getPool().query(
    "UPDATE orders SET user_id=?, items=?, total_amount=?, status=?, verification_code=?, activation_codes=?, order_number=?, is_activated=?, is_archived=?, paid_at=? WHERE id=?",
    [order.userId, JSON.stringify(order.items), order.totalAmount, order.status, order.verificationCode,
     order.activationCodes ? JSON.stringify(order.activationCodes) : null, order.orderNumber, order.isActivated ? 1 : 0, order.isArchived ? 1 : 0, order.paidAt, id]
  );
  return getOrder(id);
}

async function deleteOrder(id) {
  await getPool().query("DELETE FROM orders WHERE id = ?", [id]);
  return { success: true };
}

async function getOrdersByUser(userId) {
  const [rows] = await getPool().query("SELECT * FROM orders WHERE user_id = ? ORDER BY id DESC", [userId]);
  return rows.map(row => ({
    id: row.id, userId: row.user_id, items: row.items ? JSON.parse(row.items) : [],
    totalAmount: row.total_amount, status: row.status, verificationCode: row.verification_code,
    activationCodes: row.activation_codes, orderNumber: row.order_number,
    isActivated: row.is_activated === 1, isArchived: row.is_archived === 1,
    createdAt: row.created_at, paidAt: row.paid_at
  }));
}

async function getOrderItems(orderId) {
  const [rows] = await getPool().query(
    "SELECT * FROM order_items WHERE order_id = ? ORDER BY id",
    [orderId]
  );
  return rows.map(r => ({
    id: r.id,
    orderId: r.order_id,
    productId: r.product_id,
    productName: r.product_name,
    productShortName: r.product_short_name,
    price: r.price,
    quantity: r.quantity,
    durationDays: r.duration_days
  }));
}

async function createOrderItem(item) {
  const [result] = await getPool().query(
    `INSERT INTO order_items (order_id, product_id, product_name, product_short_name, price, quantity, duration_days)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [item.orderId, item.productId, item.productName, item.productShortName,
     item.price, item.quantity || 1, item.durationDays]
  );
  return result.insertId;
}

async function getOrderItemCodes(orderItemId) {
  const [rows] = await getPool().query(
    "SELECT * FROM order_item_codes WHERE order_item_id = ? ORDER BY id",
    [orderItemId]
  );
  return rows.map(r => ({
    id: r.id,
    orderItemId: r.order_item_id,
    code: r.code,
    isActivated: r.is_activated === 1,
    activatedAt: r.activated_at,
    activatedByUser: r.activated_by_user,
    activatedByMac: r.activated_by_mac
  }));
}

async function findOrderItemCodeByCode(code) {
  const [rows] = await getPool().query(
    `SELECT c.*, i.order_id, i.product_short_name, i.duration_days, o.user_id, o.status
     FROM order_item_codes c
     JOIN order_items i ON i.id = c.order_item_id
     JOIN orders o ON o.id = i.order_id
     WHERE c.code = ?`,
    [code]
  );
  if (rows.length === 0) return null;
  const r = rows[0];
  return {
    id: r.id,
    orderItemId: r.order_item_id,
    code: r.code,
    isActivated: r.is_activated === 1,
    activatedAt: r.activated_at,
    activatedByUser: r.activated_by_user,
    activatedByMac: r.activated_by_mac,
    orderId: r.order_id,
    productShortName: r.product_short_name,
    durationDays: r.duration_days,
    orderUserId: r.user_id,
    orderStatus: r.status
  };
}

async function markCodeActivated(codeId, userName, macAddress) {
  await getPool().query(
    `UPDATE order_item_codes
     SET is_activated = 1, activated_at = NOW(), activated_by_user = ?, activated_by_mac = ?
     WHERE id = ?`,
    [userName, macAddress, codeId]
  );
  return { success: true };
}

async function createOrderItemCode({ orderItemId, code }) {
  const [result] = await getPool().query(
    "INSERT INTO order_item_codes (order_item_id, code, is_activated) VALUES (?, ?, 0)",
    [orderItemId, code]
  );
  return result.insertId;
}

async function getUserSoftwareStatus(userName, softwareShortName) {
  const [rows] = await getPool().query(
    "SELECT * FROM user_software_status WHERE user_name = ? AND software_short_name = ?",
    [userName, softwareShortName]
  );
  if (rows.length === 0) return null;
  const r = rows[0];
  return {
    id: r.id,
    userName: r.user_name,
    softwareShortName: r.software_short_name,
    firstRun: r.first_run,
    lastActivatedAt: r.last_activated_at,
    duration: r.duration,
    expireDate: r.expire_date,
    lock: r.lock,
    lastReminderAt: r.last_reminder_at,
    reminderCount: r.reminder_count
  };
}

async function addUserSoftwareInstall(userName, softwareShortName) {
  await getPool().query(
    `INSERT INTO user_software_status (user_name, software_short_name, first_run, \`lock\`)
     VALUES (?, ?, NOW(), 0)
     ON DUPLICATE KEY UPDATE first_run = LEAST(first_run, VALUES(first_run))`,
    [userName, softwareShortName]
  );
  return getUserSoftwareStatus(userName, softwareShortName);
}

async function addUserSoftwareActivation(userName, softwareShortName, durationDays) {
  const existing = await getUserSoftwareStatus(userName, softwareShortName);
  if (!existing) {
    throw new Error('user_software_status not found; call addUserSoftwareInstall first');
  }
  const now = new Date();
  const currentExpire = existing.expireDate ? new Date(existing.expireDate) : null;
  let newExpire;
  let isRenewal = false;
  if (currentExpire && currentExpire.getTime() >= now.getTime()) {
    newExpire = new Date(currentExpire.getTime() + durationDays * 86400000);
    isRenewal = true;
  } else {
    newExpire = new Date(now.getTime() + durationDays * 86400000);
  }
  await getPool().query(
    `UPDATE user_software_status
     SET last_activated_at = NOW(), duration = COALESCE(duration, 0) + ?, expire_date = ?, \`lock\` = 0
     WHERE user_name = ? AND software_short_name = ?`,
    [durationDays, newExpire, userName, softwareShortName]
  );
  return { ...(await getUserSoftwareStatus(userName, softwareShortName)), isRenewal };
}

async function getAllUserSoftwareStatus() {
  const [rows] = await getPool().query("SELECT * FROM user_software_status ORDER BY id DESC");
  return rows.map(r => ({
    id: r.id, userName: r.user_name, softwareShortName: r.software_short_name,
    firstRun: r.first_run, lastActivatedAt: r.last_activated_at,
    duration: r.duration, expireDate: r.expire_date, lock: r.lock,
    lastReminderAt: r.last_reminder_at, reminderCount: r.reminder_count
  }));
}

async function getUserSoftwareStatusByUser(userName) {
  const [rows] = await getPool().query(
    "SELECT * FROM user_software_status WHERE user_name = ? ORDER BY id",
    [userName]
  );
  return rows.map(r => ({
    id: r.id, userName: r.user_name, softwareShortName: r.software_short_name,
    firstRun: r.first_run, lastActivatedAt: r.last_activated_at,
    duration: r.duration, expireDate: r.expire_date, lock: r.lock,
    lastReminderAt: r.last_reminder_at, reminderCount: r.reminder_count
  }));
}

async function lockUserSoftwareStatus(id, lockValue) {
  await getPool().query(
    "UPDATE user_software_status SET `lock` = ? WHERE id = ?",
    [lockValue, id]
  );
  return { success: true };
}

async function findExpiringSoon(daysAhead) {
  const [rows] = await getPool().query(
    `SELECT s.*, u.email
     FROM user_software_status s
     LEFT JOIN users u ON u.username = s.user_name
     WHERE s.expire_date > NOW() AND DATEDIFF(s.expire_date, NOW()) BETWEEN ? - 1 AND ? + 1
       AND (s.last_reminder_at IS NULL OR DATEDIFF(NOW(), s.last_reminder_at) > 14)`,
    [daysAhead, daysAhead]
  );
  return rows.map(r => ({
    id: r.id, userName: r.user_name, softwareShortName: r.software_short_name,
    expireDate: r.expire_date, email: r.email
  }));
}

async function markReminderSent(id) {
  await getPool().query(
    "UPDATE user_software_status SET last_reminder_at = NOW(), reminder_count = reminder_count + 1 WHERE id = ?",
    [id]
  );
  return { success: true };
}

// 订单归档
async function archiveExpiredOrders() {
  const thirtyDaysAgo = new Date();
  thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
  const dateStr = thirtyDaysAgo.toISOString().slice(0, 19).replace('T', ' ');
  await getPool().query("UPDATE orders SET is_archived = 1 WHERE status = 'completed' AND created_at < ?", [dateStr]);
  return { success: true };
}

// 别名函数
async function getOrderById(id) { return getOrder(id); }

// 订单状态更新
async function updateOrderStatus(id, status, verificationCode, activationCodes) {
  const updates = { status };
  if (verificationCode) updates.verificationCode = verificationCode;
  if (activationCodes) updates.activationCodes = activationCodes;
  // 条件 UPDATE：只在 status 不是 paid/completed 时才更新（防并发）
  const [result] = await getPool().query(
    "UPDATE orders SET status = ?, verification_code = ?, activation_codes = ? WHERE id = ? AND status NOT IN ('paid','completed')",
    [status, verificationCode || null, activationCodes ? JSON.stringify(activationCodes) : null, id]
  );
  if (!result.affectedRows) {
    throw new Error('ORDER_ALREADY_PROCESSED');
  }
  return getOrder(id);
}

// 更新验证码
async function updateOrderVerificationCode(id, code) {
  await getPool().query("UPDATE orders SET verification_code = ? WHERE id = ?", [code, id]);
  return { success: true };
}

// 更新激活码
async function updateOrderActivationCodes(id, codes) {
  await getPool().query("UPDATE orders SET activation_codes = ? WHERE id = ?", [JSON.stringify(codes), id]);
  return { success: true };
}

// 通过激活码查找订单
// 修复 I15: 旧实现 SELECT all 'paid' orders + JSON 解析每行 + N+1
// 新实现:直接查 order_item_codes.code 唯一索引 + JOIN orders。
// O(1) 查找,无需 JSON parse。
async function findOrderByActivationCode(activationKey) {
  if (!activationKey || typeof activationKey !== 'string') return null;
  try {
    const [rows] = await getPool().query(
      `SELECT o.* FROM order_item_codes c
       JOIN order_items i ON c.order_item_id = i.id
       JOIN orders o ON i.order_id = o.id
       WHERE c.code = ? AND o.status = 'paid'
       LIMIT 1`,
      [activationKey]
    );
    if (rows.length === 0) return null;
    const order = rows[0];
    return {
      id: order.id, userId: order.user_id,
      items: order.items ? JSON.parse(order.items) : [],
      totalAmount: order.total_amount, status: order.status,
      verificationCode: order.verification_code, activationCodes: order.activation_codes,
      orderNumber: order.order_number, isActivated: order.is_activated === 1,
      isArchived: order.is_archived === 1, createdAt: order.created_at,
      paidAt: order.paid_at
    };
  } catch (e) {
    console.error('findOrderByActivationCode error:', e);
    return null;
  }
}

// 获取归档订单
async function getArchivedOrders() {
  const [rows] = await getPool().query("SELECT * FROM orders WHERE is_archived = 1 ORDER BY id DESC");
  return rows.map(row => ({
    id: row.id, userId: row.user_id, items: row.items ? JSON.parse(row.items) : [],
    totalAmount: row.total_amount, status: row.status, verificationCode: row.verification_code,
    activationCodes: row.activation_codes, orderNumber: row.order_number,
    isActivated: row.is_activated === 1, isArchived: row.is_archived === 1,
    createdAt: row.created_at, paidAt: row.paid_at
  }));
}

// 获取有效订单
async function getValidOrders() {
  const [rows] = await getPool().query("SELECT * FROM orders WHERE is_archived = 0 ORDER BY id DESC");
  return rows.map(row => ({
    id: row.id, userId: row.user_id, items: row.items ? JSON.parse(row.items) : [],
    totalAmount: row.total_amount, status: row.status, verificationCode: row.verification_code,
    activationCodes: row.activation_codes, orderNumber: row.order_number,
    isActivated: row.is_activated === 1, isArchived: row.is_archived === 1,
    createdAt: row.created_at, paidAt: row.paid_at
  }));
}

// 获取用户订单
async function getOrdersByUserId(userId) {
  return getOrdersByUser(userId);
}

module.exports = {
  getAllOrders,
  getOrder,
  getOrderById,
  getOrderByNumber,
  createOrder,
  updateOrder,
  updateOrderStatus,
  updateOrderVerificationCode,
  updateOrderActivationCodes,
  deleteOrder,
  getOrdersByUser,
  getOrdersByUserId,
  getOrderItems,
  createOrderItem,
  getOrderItemCodes,
  findOrderItemCodeByCode,
  markCodeActivated,
  createOrderItemCode,
  getUserSoftwareStatus,
  addUserSoftwareInstall,
  addUserSoftwareActivation,
  getAllUserSoftwareStatus,
  getUserSoftwareStatusByUser,
  lockUserSoftwareStatus,
  findExpiringSoon,
  markReminderSent,
  getArchivedOrders,
  getValidOrders,
  findOrderByActivationCode,
  archiveExpiredOrders
};
