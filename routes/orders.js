'use strict';

/**
 * 订单与支付路由：下单、查询、验证付款、管理员确认、PayPal Webhook、
 * 到期检查 / 提醒 Cron、激活码生成，以及订单确认 / 支付成功两封邮件模板。
 *
 * 从 server.js 抽出（拆分巨型单体）。邮件模板与订单流程同域，随本模块一起维护。
 *
 * @param {import('express').Express} app
 * @param {object} deps
 */

const crypto = require('crypto');
const https = require('https');
const nodemailer = require('nodemailer');

module.exports = function registerOrderRoutes(app, deps) {
  const {
    db, requireAuth, requireUserAuth, sendEmail, generateActivationCodes,
    resolveAndValidateOrderItem, writeOperationLog, writeOrderLog,
    verifyPayPalWebhook, writeEmailLog
  } = deps;
  app.post('/api/orders', requireUserAuth, async (req, res) => {
    const { items, paymentMethod } = req.body;
  
    // 基本结构校验
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: '订单商品不能为空' });
    }
    if (items.length > 50) {
      return res.status(400).json({ error: '单次订单商品过多' });
    }
  
    // 校验 + 重算每条（任一条失败整批拒绝，避免半截订单）
    const normalizedItems = [];
    let serverTotal = 0;
    for (const rawItem of items) {
      let result;
      try {
        result = await resolveAndValidateOrderItem(rawItem, (id) => db.getProduct(id));
      } catch (err) {
        console.error('[POST /api/orders] validate error:', err);
        return res.status(500).json({ error: '订单校验失败' });
      }
      if (result.error) {
        return res.status(400).json({ error: result.error });
      }
      normalizedItems.push(result.normalized);
      // 服务端累计金额（先乘 100 转分再加，避免浮点尾差）
      const lineTotal = Math.round(result.normalized.price * result.normalized.quantity * 100) / 100;
      serverTotal = Math.round((serverTotal + lineTotal) * 100) / 100;
    }
  
    // 生成订单编号: BL + 年月日时分秒 + 7位十六进制随机
    const now = new Date();
    const dateStr = now.getFullYear() +
      String(now.getMonth() + 1).padStart(2, '0') +
      String(now.getDate()).padStart(2, '0') +
      String(now.getHours()).padStart(2, '0') +
      String(now.getMinutes()).padStart(2, '0') +
      String(now.getSeconds()).padStart(2, '0');
    const orderNumber = 'BL' + dateStr + crypto.randomBytes(4).toString('hex').toUpperCase();
  
    // 写库只用服务端正本；完全不收客户端的 price / totalAmount / productName
    const order = await db.createOrder({
      userId: req.session.userId,
      items: normalizedItems,
      totalAmount: serverTotal,
      paymentMethod: paymentMethod,
      orderNumber: orderNumber
    });
  
    // 获取用户信息并发送订单确认邮件
    const user = await db.getUserById(req.session.userId);
    if (user && user.email) {
      // 异步发送邮件，不阻塞响应
      // createOrder 返回 { id, orderNumber }，补全 sendOrderConfirmationEmail 需要的字段
      const orderForEmail = {
        id: order.id,
        orderNumber: order.orderNumber,
        totalAmount: serverTotal,
        createdAt: now
      };
      sendOrderConfirmationEmail(orderForEmail, user, normalizedItems).catch(err => {
        console.error('Order email error:', err);
      });
    }
  
    writeOrderLog(order.id, 'ORDER_CREATED', user?.username || 'unknown', `New order created, amount: ¥${serverTotal}, payment: ${paymentMethod || 'bank_transfer'}`);
  
    // 响应里把服务端正本回给前端（前端用以更新 UI/历史）
    res.status(201).json({
      id: order.id,
      orderNumber: order.orderNumber,
      items: normalizedItems,
      totalAmount: serverTotal
    });
  });
  
  // 获取用户订单列表
  app.get('/api/orders', requireUserAuth, async (req, res) => {
    const orders = await db.getOrdersByUserId(req.session.userId);
    res.json(orders);
  });
  
  // 获取所有订单（管理员）
  app.get('/api/orders/all', requireAuth, async (req, res) => {
    // 自动归档24小时前未支付的订单
    await db.archiveExpiredOrders();
  
    const { filter } = req.query;
    let orders;
  
    if (filter === 'archived') {
      orders = await db.getArchivedOrders();
    } else {
      orders = await db.getValidOrders();
    }
  
    // 补充用户信息
    const enrichedOrders = await Promise.all(orders.map(async order => {
      const user = order.userId ? await db.getUserById(order.userId) : null;
      return {
        ...order,
        userName: user ? (user.realName || user.username) : null,
        userEmail: user ? user.email : null
      };
    }));
    res.json(enrichedOrders);
  });
  
  // 获取订单详情
  app.get('/api/orders/:id', requireUserAuth, async (req, res) => {
    const order = await db.getOrderById(req.params.id);
    if (!order) {
      return res.status(404).json({ error: '订单不存在' });
    }
    // 确保只能查看自己的订单
    if (order.userId !== req.session.userId) {
      return res.status(403).json({ error: '无权访问此订单' });
    }
    res.json(order);
  });
  
  // 验证支付验证码
  app.post('/api/orders/:id/verify', requireUserAuth, async (req, res) => {
    const { verificationCode } = req.body;
    const order = await db.getOrderById(req.params.id);
  
    if (!order) {
      return res.status(404).json({ error: '订单不存在' });
    }
  
    if (order.userId !== req.session.userId) {
      return res.status(403).json({ error: '无权访问此订单' });
    }
  
    if (order.status === 'paid') {
      return res.status(400).json({ error: '订单已支付' });
    }
  
    // 验证验证码 - 直接比对订单中的验证码
    if (order.verificationCode && order.verificationCode === verificationCode) {
      // 生成5组激活码
      const activationCodes = generateActivationCodes(1);
  
      // 更新订单状态并保存激活码（条件 UPDATE 防并发）
      let updatedOrder;
      try {
        updatedOrder = await db.updateOrderStatus(order.id, 'paid', verificationCode, activationCodes);
      } catch (e) {
        if (e.message === 'ORDER_ALREADY_PROCESSED') {
          return res.status(400).json({ error: '订单已支付或状态不允许' });
        }
        throw e;
      }
  
      // 获取用户信息和订单商品
      const user = await db.getUserById(req.session.userId);
      const itemsWithDetails = await Promise.all(order.items.map(async item => {
        const product = await db.getProduct(item.productId);
        return { ...item, product };
      }));
  
      // 发送支付成功邮件（含下载链接和激活码）
      if (user && user.email) {
        sendOrderPaidEmail(updatedOrder, user, itemsWithDetails, activationCodes).catch(err => {
          console.error('Order paid email error:', err);
        });
      }
  
      writeOrderLog(order.id, 'ORDER_PAID', user?.username || 'unknown', `Order paid and verified, amount: ¥${order.totalAmount}`);
  
      res.json({
        success: true,
        message: '支付验证成功',
        activationCodes: activationCodes
      });
    } else {
      res.status(400).json({ error: '验证码错误' });
    }
  });
  
  // 管理员确认收款（为订单生成激活码、标记为已支付、发邮件）
  app.post('/api/admin/orders/:id/approve-payment', requireAuth, async (req, res) => {
    try {
      const orderId = parseInt(req.params.id);
  
      // 查订单
      const orderRows = await db.query("SELECT * FROM orders WHERE id = ?", [orderId]);
      if (orderRows.length === 0) return res.status(404).json({ error: '订单不存在' });
      const order = orderRows[0];
  
      if (order.status === 'paid' || order.status === 'completed') {
        return res.status(400).json({ error: '订单已支付' });
      }
  
      // 修复 I14: 用事务包裹"更新订单状态 + 写入激活码"两步,防中途失败导致部分激活
      const items = await db.getOrderItems(orderId);
      const generatedCodes = await db.withTransaction(async (conn) => {
        const [updateResult] = await conn.query(
          "UPDATE orders SET status='paid', paid_at=NOW() WHERE id = ? AND status NOT IN ('paid','completed')",
          [orderId]
        );
        if (!updateResult.affectedRows) {
          throw new Error('ORDER_ALREADY_PROCESSED');
        }
        const codes = [];
        for (const item of items) {
          const code = generateActivationCodes(1)[0];
          await conn.query(
            "INSERT INTO order_item_codes (order_item_id, code, is_activated) VALUES (?, ?, 0)",
            [item.id, code]
          );
          codes.push({ productShortName: item.productShortName, code });
        }
        return codes;
      }).catch(err => {
        if (err.message === 'ORDER_ALREADY_PROCESSED') {
          // 上层会处理这个状态
          throw err;
        }
        throw err;
      });
  
      // 发邮件给用户
      // 注: order.* 来自 db.getOrder() 直接 row map,DB 列名保持 snake_case(user_id / created_at 等)
      //     getOrder() 已在 db.js 内做一次映射,对外暴露 camelCase;此处是内部 helper 链,无需二次转换
      const userRows = await db.query("SELECT email FROM users WHERE id = ?", [order.user_id]);
      if (userRows.length > 0 && userRows[0].email) {
        const codeList = generatedCodes.map(c => `  ${c.productShortName}: ${c.code}`).join('\n');
        await sendEmail({
          to: userRows[0].email,
          subject: `订单 #${order.order_number} 已确认收款`,
          text: `您的订单已确认收款，激活码如下：\n${codeList}\n\n请在软件中输入激活码完成激活。`
        });
      }
  
      writeOperationLog('APPROVE_PAYMENT', req.session.username, `Order #${orderId}`);
  
      res.json({ success: true, codes: generatedCodes });
    } catch (e) {
      if (e.message === 'ORDER_ALREADY_PROCESSED') {
        return res.status(400).json({ error: '订单已支付或状态不允许' });
      }
      console.error('Approve payment error:', e);
      res.status(500).json({ error: '确认收款失败' });
    }
  });
  
  // 管理员：列出所有用户软件状态
  app.get('/api/admin/user-software-status', requireAuth, async (req, res) => {
    try {
      const items = await db.getAllUserSoftwareStatus();
      res.json(items);
    } catch (e) {
      console.error('Admin list user software status error:', e);
      res.status(500).json({ error: '获取失败' });
    }
  });
  
  // 管理员：锁定 USS（lock=2）
  app.post('/api/admin/user-software-status/:id/lock', requireAuth, async (req, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: '无效的 ID' });
      await db.lockUserSoftwareStatus(id, 2);
      writeOperationLog('ADMIN_LOCK', req.session.username, `USS #${id}`);
      res.json({ success: true });
    } catch (e) {
      console.error('Admin lock error:', e);
      res.status(500).json({ error: '锁定失败' });
    }
  });
  
  // 管理员：解锁 USS（lock=0）
  app.post('/api/admin/user-software-status/:id/unlock', requireAuth, async (req, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: '无效的 ID' });
      // 解锁同时延长到期日 30 天（避免下次 cron 立即重新锁定）
      await db.query(
        "UPDATE user_software_status SET `lock` = 0, expire_date = DATE_ADD(GREATEST(expire_date, NOW()), INTERVAL 30 DAY) WHERE id = ?",
        [id]
      );
      writeOperationLog('ADMIN_UNLOCK', req.session.username, `USS #${id} (extended 30d)`);
      res.json({ success: true });
    } catch (e) {
      console.error('Admin unlock error:', e);
      res.status(500).json({ error: '解锁失败' });
    }
  });
  
  /**
   * 从 PayPal webhook resource 中解析「实际收到的金额」与「币种」（B-2）
   *
   * PayPal 两种事件形态的 resource 结构不同：
   *   - CHECKOUT.ORDER.COMPLETED  : resource.amount = { value: "9.99", currency_code: "CNY" }
   *                                  或 resource.purchase_units[0].amount = { ... }
   *   - PAYMENT.CAPTURE.COMPLETED: resource.amount = { value: "9.99", currency_code: "CNY" }
   *                                  （capture 事件字段在顶层）
   *   - 旧版 / 部分场景           : resource.amount = "9.99"（纯字符串） + resource.currency_code
   *
   * 返回 { amount: Number, currency: string } 或 null（解析不出来）。
   * 一律以「分」为单位比较，避免浮点尾差导致 9.99 !== 9.99 的误判。
   */
  function extractPayPalAmount(resource) {
    if (!resource || typeof resource !== 'object') return null;
  
    // 候选金额来源，按优先级
    const amountSources = [
      resource.amount,                                   // v2: { value, currency_code }
      resource.purchase_units?.[0]?.amount              // v2: 挂在 purchase_units 上
    ];
  
    for (const src of amountSources) {
      if (!src) continue;
  
      // 形态 1: { value: "9.99", currency_code: "CNY" }
      if (typeof src === 'object' && typeof src.value === 'string') {
        const parsed = Number(src.value);
        if (!Number.isFinite(parsed) || parsed < 0) return null;
        const currency = src.currency_code
          || resource.currency_code
          || resource.purchase_units?.[0]?.amount?.currency_code
          || null;
        if (!currency) return null;
        return { amount: parsed, currency };
      }
  
      // 形态 2: 纯字符串 "9.99"（此时币种在 resource.currency_code）
      if (typeof src === 'string') {
        const parsed = Number(src);
        if (!Number.isFinite(parsed) || parsed < 0) return null;
        const currency = resource.currency_code || null;
        if (!currency) return null;
        return { amount: parsed, currency };
      }
    }
  
    return null;
  }
  
  // PayPal webhook（修复 S2：强制签名校验，fail-closed if PAYPAL_WEBHOOK_ID 未配置）
  // B-2 修复：验签之后、置 paid 之前，必须比对实付金额与订单金额
  app.post('/api/paypal/webhook', async (req, res) => {
    try {
      // 修复 S2：必须先验证签名，再处理业务逻辑
      // req.rawBody 由全局 express.json 的 verify 回调注入（Buffer）
      const rawBody = req.rawBody || Buffer.from(JSON.stringify(req.body || {}));
      const verification = await verifyPayPalWebhook(req.headers, rawBody);
  
      const { event_type, resource } = req.body || {};
  
      // 审计日志：记录所有尝试（无论验证是否通过）
      writeOperationLog(
        'PAYPAL_WEBHOOK_ATTEMPT',
        'paypal',
        `Event: ${event_type || 'unknown'}, Verified: ${verification.valid}, Reason: ${verification.error || 'ok'}`
      );
  
      if (!verification.valid) {
        return res.status(401).json({ error: 'Invalid signature', reason: verification.error });
      }
  
      // 只处理支付完成事件
      if (event_type !== 'CHECKOUT.ORDER.COMPLETED' && event_type !== 'PAYMENT.CAPTURE.COMPLETED') {
        return res.json({ received: true, processed: false });
      }
  
      // 提取 custom_id（即 orderId）
      const customId = resource?.custom_id || resource?.purchase_units?.[0]?.custom_id;
      if (!customId) {
        return res.status(400).json({ error: 'No custom_id' });
      }
  
      // custom_id 必须是纯数字串，避免 "57abc" 被 parseInt 截断成 57 而命中他人订单
      if (!/^\d+$/.test(String(customId))) {
        return res.status(400).json({ error: 'Malformed custom_id' });
      }
  
      const orderId = parseInt(customId, 10);
      if (!Number.isSafeInteger(orderId) || orderId <= 0) {
        return res.status(400).json({ error: 'Malformed custom_id' });
      }
  
      const orderRows = await db.query("SELECT * FROM orders WHERE id = ?", [orderId]);
      if (orderRows.length === 0) return res.status(404).json({ error: 'Order not found' });
      const order = orderRows[0];
  
      // ===== B-2 修复：金额与币种强校验 =====
      // 签名有效只证明「这确实是 PayPal 发的」，不证明「金额正确」。
      // 若不比对，任何人可用 ¥0.01 的 PayPal 订单触发任意高额订单发货。
      const paid = extractPayPalAmount(resource);
      if (!paid) {
        writeOperationLog(
          'PAYPAL_AMOUNT_MISSING',
          'paypal',
          `Order #${orderId}: cannot parse amount from resource`
        );
        return res.status(400).json({
          error: 'Amount missing in webhook payload',
          orderId
        });
      }
  
      const expectedAmount = Number(order.total_amount);
      if (!Number.isFinite(expectedAmount) || expectedAmount < 0) {
        // 订单自身金额异常（脏数据），同样 fail-closed
        writeOperationLog(
          'PAYPAL_AMOUNT_MISMATCH',
          'paypal',
          `Order #${orderId}: order.total_amount is invalid (${order.total_amount})`
        );
        return res.status(400).json({ error: 'Order amount is invalid', orderId });
      }
  
      if (paid.currency !== 'CNY') {
        writeOperationLog(
          'PAYPAL_CURRENCY_MISMATCH',
          'paypal',
          `Order #${orderId}: expected CNY, got ${paid.currency} ${paid.amount}`
        );
        return res.status(400).json({
          error: 'Currency mismatch',
          expected: 'CNY',
          received: paid.currency,
          orderId
        });
      }
  
      // 以「分」为最小单位做整数比较，杜绝浮点尾差
      const receivedCents = Math.round(paid.amount * 100);
      const expectedCents = Math.round(expectedAmount * 100);
      if (receivedCents !== expectedCents) {
        writeOperationLog(
          'PAYPAL_AMOUNT_MISMATCH',
          'paypal',
          `Order #${orderId}: expected ${expectedAmount} CNY (${expectedCents} cents), got ${paid.amount} CNY (${receivedCents} cents)`
        );
        return res.status(400).json({
          error: 'Amount mismatch',
          expected: expectedAmount,
          received: paid.amount,
          currency: paid.currency,
          orderId
        });
      }
      // ===== B-2 修复结束 =====
  
      // 幂等性：已处理过
      if (order.status === 'paid' || order.status === 'completed') {
        return res.json({ received: true, alreadyProcessed: true });
      }
  
      // 条件更新订单状态为 paid（防并发）
      const updateResult = await db.query(
        "UPDATE orders SET status='paid', paid_at=NOW(), payment_method='paypal', paypal_order_id=? WHERE id = ? AND status NOT IN ('paid','completed')",
        [resource.id || null, orderId]
      );
      if (!updateResult.affectedRows) {
        return res.json({ received: true, alreadyProcessed: true });
      }
  
      // 为每个 order_item 生成激活码
      const items = await db.getOrderItems(orderId);
      const generatedCodes = [];
      for (const item of items) {
        const code = generateActivationCodes(1)[0];
        await db.createOrderItemCode({ orderItemId: item.id, code });
        generatedCodes.push({ productShortName: item.productShortName, code });
      }
  
      // 发邮件
      // 注: order.* 来自 db.getOrder() 直接 row map,DB 列名保持 snake_case
      const userRows = await db.query("SELECT email FROM users WHERE id = ?", [order.user_id]);
      if (userRows.length > 0 && userRows[0].email) {
        const codeList = generatedCodes.map(c => `  ${c.productShortName}: ${c.code}`).join('\n');
        await sendEmail({
          to: userRows[0].email,
          subject: `订单 #${order.order_number} 支付成功`,
          text: `您的订单已支付成功，激活码如下：\n${codeList}\n\n请在软件中输入激活码完成激活。`
        });
      }
  
      writeOperationLog('PAYPAL_WEBHOOK', 'paypal', `Order #${orderId}`);
  
      res.json({ received: true, processed: true });
    } catch (e) {
      console.error('PayPal webhook error:', e);
      res.status(500).json({ error: 'Webhook processing failed' });
    }
  });
  
  // Cron: 自动锁定过期记录（每日运行）
  app.post('/api/cron/expire-check', async (req, res) => {
    try {
      const token = req.headers['x-cron-token'] || req.query.token;
      const expectedToken = process.env.CRON_TOKEN;
      if (!expectedToken) {
        console.error('CRON_TOKEN env var is not configured');
        return res.status(500).json({ error: 'Server misconfigured' });
      }
      if (token !== expectedToken) {
        return res.status(401).json({ error: 'Unauthorized' });
      }
  
      const result = await db.query(
        "UPDATE user_software_status SET `lock` = 1 WHERE expire_date < NOW() AND `lock` = 0"
      );
      const count = result.affectedRows || 0;
  
      writeOperationLog('CRON_EXPIRE_CHECK', 'system', `Locked ${count} records`);
  
      res.json({ success: true, lockedCount: count });
    } catch (e) {
      console.error('Cron expire check error:', e);
      res.status(500).json({ error: 'Cron failed' });
    }
  });
  
  // Cron: 到期前 15 天邮件提醒（每日运行）
  app.post('/api/cron/expiry-reminder', async (req, res) => {
    try {
      const token = req.headers['x-cron-token'] || req.query.token;
      const expectedToken = process.env.CRON_TOKEN;
      if (!expectedToken) {
        console.error('CRON_TOKEN env var is not configured');
        return res.status(500).json({ error: 'Server misconfigured' });
      }
      if (token !== expectedToken) {
        return res.status(401).json({ error: 'Unauthorized' });
      }
  
      const expiring = await db.findExpiringSoon(15);
      let sentCount = 0;
  
      for (const item of expiring) {
        if (!item.email) continue;
  
        const expireDateStr = item.expireDate ? new Date(item.expireDate).toISOString().split('T')[0] : '未知';
        await sendEmail({
          to: item.email,
          subject: `${item.softwareShortName} 即将到期提醒`,
          text: `您的 ${item.softwareShortName} 软件将在 15 天后（${expireDateStr}）到期。\n请及时续费以免影响使用。`
        });
  
        await db.markReminderSent(item.id);
        sentCount++;
      }
  
      writeOperationLog('CRON_EXPIRY_REMINDER', 'system', `Sent ${sentCount} reminders`);
  
      res.json({ success: true, sentCount });
    } catch (e) {
      console.error('Cron expiry reminder error:', e);
      res.status(500).json({ error: 'Cron failed' });
    }
  });
  
  // 为订单生成验证码（管理员）
  app.post('/api/orders/:id/generate-code', requireAuth, async (req, res) => {
    const order = await db.getOrderById(req.params.id);
  
    if (!order) {
      return res.status(404).json({ error: '订单不存在' });
    }
  
    if (order.status === 'paid') {
      return res.status(400).json({ error: '订单已支付' });
    }
  
    // 生成5位数验证码（修复 S5：用 crypto.randomInt 替代 Math.random）
    const code = String(crypto.randomInt(0, 100000)).padStart(5, '0');
  
    // 保存验证码到订单
    await db.updateOrderVerificationCode(order.id, code);
  
    // 记录操作日志
    const adminUsername = req.session.userName || req.session.username || 'admin';
    db.addOperationLog(adminUsername, 'ORDER_GENERATE_CODE', String(order.id), `Generated verification code for order #${order.id}`);
  
    res.json({ success: true, code: code });
  });
  
  // 为已支付的订单生成/重新生成授权码（管理员）
  app.post('/api/orders/:id/generate-activation-codes', requireAuth, async (req, res) => {
    try {
      const orderId = parseInt(req.params.id);
      console.log('Generating activation codes for order:', orderId);
  
      const order = await db.getOrderById(orderId);
      console.log('Order found:', order ? 'yes' : 'no', 'status:', order?.status);
  
      if (!order) {
        return res.status(404).json({ error: '订单不存在' });
      }
  
      if (order.status !== 'paid') {
        return res.status(400).json({ error: '只有已支付的订单可以生成授权码，当前状态：' + order.status });
      }
  
      // 生成5组激活码
      const activationCodes = generateActivationCodes(1);
      console.log('Generated codes:', activationCodes);
  
      // 保存激活码到订单
      const result = await db.updateOrderActivationCodes(order.id, activationCodes);
      console.log('Update result:', result);
  
      // 记录操作日志
      const adminUsername = req.session.userName || req.session.username || 'admin';
      db.addOperationLog(adminUsername, 'ORDER_GENERATE_CODES', String(order.id), `Generated activation codes for order #${order.id}`);
  
      res.json({ success: true, activationCodes: activationCodes });
    } catch (error) {
      console.error('generate-activation-codes error:', error);
      res.status(500).json({ error: '服务器错误' });
    }
  });
  
  // 获取订单的完整商品信息
  //
  // 管理员（req.session.isAdmin）可查看全站任意订单 —— 后台订单列表点进详情时
  // 看的往往不是自己的订单；普通用户仍然只能看自己的。
  app.get('/api/orders/:id/details', requireUserAuth, async (req, res) => {
    try {
      const order = await db.getOrderById(req.params.id);
      if (!order) {
        return res.status(404).json({ error: '订单不存在' });
      }

      const isAdmin = Boolean(req.session && req.session.isAdmin);
      if (!isAdmin && Number(order.userId) !== Number(req.session.userId)) {
        return res.status(403).json({ error: '无权访问此订单' });
      }

      // 获取商品详情
      const orderItems = Array.isArray(order.items) ? order.items : [];
      const itemsWithDetails = await Promise.all(orderItems.map(async item => {
        const product = await db.getProduct(item.productId);
        return {
          ...item,
          product: product
        };
      }));

      res.json({
        order: order,
        items: itemsWithDetails
      });
    } catch (error) {
      console.error('GET /api/orders/:id/details error:', error);
      res.status(500).json({ error: '获取订单详情失败' });
    }
  });
  
  // ============ API路由 - 软件激活 ============
  
  // 提交软件激活申请（公开接口）
  
  // ============ 订单确认邮件函数 ============
  async function sendOrderConfirmationEmail(order, user, items) {
    const settings = await db.getSettings();
    const email = settings?.smtp;
  
    if (!email?.host || !email?.user || !email?.from) {
      console.log('Email not configured, skipping order confirmation email');
      return false;
    }
  
    if (!user.email) {
      console.log('User has no email, skipping order confirmation email');
      return false;
    }
  
    try {
      const transporter = nodemailer.createTransport({
        host: email.host,
        port: email.port,
        secure: email.secure,
        auth: {
          user: email.user,
          pass: email.password
        }
      });
  
      const companyName = settings.companyName || '博铭科技';
      const wechatId = settings.wechatId || 'xpcustomer';
  
      // 构建商品列表
      let productListHtml = '';
      let productListText = '';
      for (let i = 0; i < items.length; i++) {
        const product = await db.getProduct(items[i].productId);
        const name = product ? product.name : items[i].name;
        productListHtml += `<li>${name} - ¥${items[i].price} x ${items[i].quantity || 1}</li>`;
        productListText += `${i + 1}. ${name} - ¥${items[i].price} x ${items[i].quantity || 1}\n`;
      }
  
      const orderDate = new Date(order.createdAt).toLocaleString('zh-CN');
      const subject = companyName + ' - 订单 #' + order.id + ' 已确认';
  
      const html = `
        <h2>${companyName} - 订单确认</h2>
        <p>您好 ${user.username}，</p>
        <p>您的订单已成功提交！以下是订单详情：</p>
  
        <h3>订单信息</h3>
        <ul>
          <li><strong>订单编号：</strong>#${order.id}</li>
          <li><strong>订单时间：</strong>${orderDate}</li>
          <li><strong>订单金额：</strong>¥${order.totalAmount}</li>
          <li><strong>订单状态：</strong>待支付</li>
        </ul>
  
        <h3>商品清单</h3>
        <ul>
          ${productListHtml}
        </ul>
  
        <h3>支付说明</h3>
        <p>请通过微信转账完成支付，然后联系客服获取激活码。</p>
        <p><strong>微信号：</strong>${wechatId}</p>
        <p>联系客服时，请提供您的订单编号 <strong>#${order.id}</strong>。</p>
  
        <p>支付完成后，在订单详情页面输入激活码即可完成验证并下载软件。</p>
  
        <p>如有任何问题，请联系客服。</p>
  
        <p>感谢您的购买！</p>
        <p>${companyName} 团队</p>
      `;
  
      const text = `
  ${companyName} - 订单确认
  
  您好 ${user.username}，
  
  您的订单已成功提交！以下是订单详情：
  
  订单信息
  - 订单编号：#${order.id}
  - 订单时间：${orderDate}
  - 订单金额：¥${order.totalAmount}
  - 订单状态：待支付
  
  商品清单
  ${productListText}
  
  支付说明
  请通过微信转账完成支付，然后联系客服获取激活码。
  微信号：${wechatId}
  联系客服时，请提供您的订单编号 #${order.id}。
  
  支付完成后，在订单详情页面输入激活码即可完成验证并下载软件。
  
  如有任何问题，请联系客服。
  
  感谢您的购买！
  ${companyName} 团队
      `;
  
      // 发送邮件给用户
      await transporter.sendMail({
        from: email.from,
        to: user.email,
        subject: subject,
        text: text,
        html: html
      });
  
      console.log('Order confirmation email sent to ' + user.email);
      writeEmailLog('ORDER_CONFIRMATION', user.email, `Order #${order.id} confirmation sent`);
  
      // 同时发送邮件给管理员
      if (settings.adminEmail) {
        const adminSubject = companyName + ' - 新订单 #' + order.id + ' - ¥' + order.totalAmount;
        const adminHtml = `
          <h2>${companyName} - 新订单通知</h2>
          <p>您有一笔新订单！订单详情如下：</p>
  
          <h3>订单信息</h3>
          <ul>
            <li><strong>订单编号：</strong>#${order.id}</li>
            <li><strong>客户用户名：</strong>${user.username}</li>
            <li><strong>客户邮箱：</strong>${user.email}</li>
            <li><strong>客户电话：</strong>${user.phone || '未填写'}</li>
            <li><strong>订单时间：</strong>${orderDate}</li>
            <li><strong>订单金额：</strong>¥${order.totalAmount}</li>
            <li><strong>订单状态：</strong>待支付</li>
          </ul>
  
          <h3>商品清单</h3>
          <ul>
            ${productListHtml}
          </ul>
  
          <p>请等待客户完成支付。</p>
        `;
  
        const adminText = `
  ${companyName} - 新订单通知
  
  您有一笔新订单！订单详情如下：
  
  订单信息
  - 订单编号：#${order.id}
  - 客户用户名：${user.username}
  - 客户邮箱：${user.email}
  - 客户电话：${user.phone || '未填写'}
  - 订单时间：${orderDate}
  - 订单金额：¥${order.totalAmount}
  - 订单状态：待支付
  
  商品清单
  ${productListText}
  
  请等待客户完成支付。
        `;
  
        await transporter.sendMail({
          from: email.from,
          to: settings.adminEmail,
          subject: adminSubject,
          text: adminText,
          html: adminHtml
        });
  
        console.log('Order notification email sent to admin ' + settings.adminEmail);
        writeEmailLog('ORDER_NOTIFICATION', settings.adminEmail, `New order #${order.id} notification sent`);
      }
  
      return true;
    } catch (error) {
      console.error('Failed to send order confirmation email:', error.message);
      writeEmailLog('FAILED', user.email, `Order #${order.id} confirmation failed: ${error.message}`);
      return false;
    }
  }
  
  // ============ 支付成功邮件函数（含下载链接）============
  async function sendOrderPaidEmail(order, user, items, activationCodes) {
    const settings = await db.getSettings();
    const email = settings?.smtp;
  
    if (!email?.host || !email?.user || !email?.from) {
      console.log('Email not configured, skipping order paid email');
      return false;
    }
  
    if (!user.email) {
      console.log('User has no email, skipping order paid email');
      return false;
    }
  
    try {
      const transporter = nodemailer.createTransport({
        host: email.host,
        port: email.port,
        secure: email.secure,
        auth: {
          user: email.user,
          pass: email.password
        }
      });
  
      const companyName = settings.companyName || '博铭科技';
      // baseUrl fallback 链:settings.ssl.domain > process.env.PORT
      // HTTP 端口从 .env 读,不走 DB settings(列已删)
      const baseUrl = settings.ssl?.domain
        ? 'https://' + settings.ssl.domain
        : ('http://localhost:' + (process.env.PORT || 15000));
  
      // 构建商品列表和下载链接
      let productListHtml = '';
      let productListText = '';
      for (const item of items) {
        const product = await db.getProduct(item.productId);
        const name = product ? product.name : item.name;
        let downloadUrl = '';
        if (product && product.downloadUrl) {
          downloadUrl = product.externalLink ? product.downloadUrl : baseUrl + product.downloadUrl;
        }
        const hasDownload = downloadUrl && downloadUrl.trim() !== '';
  
        productListHtml += `<li>${name} - ¥${item.price} x ${item.quantity || 1}`;
        if (hasDownload) {
          productListHtml += `<br><a href="${downloadUrl}" style="color: #10b981; text-decoration: none;">点击下载</a>`;
        }
        productListHtml += `</li>`;
  
        productListText += `${name} - ¥${item.price} x ${item.quantity || 1}`;
        if (hasDownload) {
          productListText += ` 下载地址: ${downloadUrl}`;
        }
        productListText += `\n`;
      }
  
      // 构建激活码列表
      let activationCodesHtml = '';
      let activationCodesText = '';
      if (activationCodes && activationCodes.length > 0) {
        activationCodesHtml = `
          <h3>授权码</h3>
          <div style="background: #f5f5f5; padding: 15px; border-radius: 6px; font-family: monospace; font-size: 14px;">
            ${activationCodes.map(code => `<div style="margin: 5px 0;">${code}</div>`).join('')}
          </div>
          <p style="color: #666; font-size: 12px; margin-top: 10px;">请妥善保管您的授权码，每组授权码可供一台设备使用。</p>
        `;
        activationCodesText = '\n授权码：\n' + activationCodes.join('\n') + '\n请妥善保管您的授权码，每组授权码可供一台设备使用。\n';
      }
  
      const orderDate = new Date(order.createdAt).toLocaleString('zh-CN');
      const paidDate = new Date(order.paidAt || order.createdAt).toLocaleString('zh-CN');
      const subject = companyName + ' - 订单 #' + order.id + ' 支付成功';
  
      const html = `
        <h2>${companyName} - 支付成功</h2>
        <p>您好 ${user.username}，</p>
        <p>恭喜！您的订单已支付成功！以下是订单详情：</p>
  
        <h3>订单信息</h3>
        <ul>
          <li><strong>订单编号：</strong>#${order.id}</li>
          <li><strong>下单时间：</strong>${orderDate}</li>
          <li><strong>支付时间：</strong>${paidDate}</li>
          <li><strong>订单金额：</strong>¥${order.totalAmount}</li>
          <li><strong>订单状态：</strong>已支付 ✓</li>
        </ul>
  
        <h3>商品清单及下载链接</h3>
        <ul>
          ${productListHtml}
        </ul>
  
        ${activationCodesHtml}
  
        <p>您可以点击上述下载链接获取软件安装包。</p>
  
        <p>如有任何问题，请联系客服。</p>
  
        <p>感谢您的购买！</p>
        <p>${companyName} 团队</p>
      `;
  
      const text = `
  ${companyName} - 支付成功
  
  您好 ${user.username}，
  
  恭喜！您的订单已支付成功！以下是订单详情：
  
  订单信息
  - 订单编号：#${order.id}
  - 下单时间：${orderDate}
  - 支付时间：${paidDate}
  - 订单金额：¥${order.totalAmount}
  - 订单状态：已支付 ✓
  
  商品清单及下载链接
  ${productListText}
  
  ${activationCodesText}
  您可以点击上述下载链接获取软件安装包。
  
  如有任何问题，请联系客服。
  
  感谢您的购买！
  ${companyName} 团队
      `;
  
      await transporter.sendMail({
        from: email.from,
        to: user.email,
        subject: subject,
        text: text,
        html: html
      });
  
      console.log('Order paid email sent to ' + user.email);
      writeEmailLog('ORDER_PAID', user.email, `Order #${order.id} paid confirmation sent`);
  
      // 同时发送邮件给管理员
      if (settings.adminEmail) {
        const adminSubject = companyName + ' - 订单 #' + order.id + ' 已支付 - ¥' + order.totalAmount;
        const adminHtml = `
          <h2>${companyName} - 订单支付通知</h2>
          <p>有一笔订单已完成支付！订单详情如下：</p>
  
          <h3>订单信息</h3>
          <ul>
            <li><strong>订单编号：</strong>#${order.id}</li>
            <li><strong>客户用户名：</strong>${user.username}</li>
            <li><strong>客户邮箱：</strong>${user.email}</li>
            <li><strong>客户电话：</strong>${user.phone || '未填写'}</li>
            <li><strong>下单时间：</strong>${orderDate}</li>
            <li><strong>支付时间：</strong>${paidDate}</li>
            <li><strong>订单金额：</strong>¥${order.totalAmount}</li>
            <li><strong>订单状态：</strong>已支付 ✓</li>
          </ul>
  
          <h3>商品清单</h3>
          <ul>
            ${productListHtml}
          </ul>
        `;
  
        const adminText = `
  ${companyName} - 订单支付通知
  
  有一笔订单已完成支付！订单详情如下：
  
  订单信息
  - 订单编号：#${order.id}
  - 客户用户名：${user.username}
  - 客户邮箱：${user.email}
  - 客户电话：${user.phone || '未填写'}
  - 下单时间：${orderDate}
  - 支付时间：${paidDate}
  - 订单金额：¥${order.totalAmount}
  - 订单状态：已支付 ✓
  
  商品清单
  ${productListText}
        `;
  
        await transporter.sendMail({
          from: email.from,
          to: settings.adminEmail,
          subject: adminSubject,
          text: adminText,
          html: adminHtml
        });
  
        console.log('Order paid notification email sent to admin ' + settings.adminEmail);
        writeEmailLog('ORDER_PAID_NOTIFICATION', settings.adminEmail, `Order #${order.id} paid notification sent`);
      }
  
      return true;
    } catch (error) {
      console.error('Failed to send order paid email:', error.message);
      writeEmailLog('FAILED', user.email, `Order #${order.id} paid email failed: ${error.message}`);
      return false;
    }
  }
  
  // 测试发送邮件
};
