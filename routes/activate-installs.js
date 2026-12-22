'use strict';

/**
 * 软件激活与安装记录路由：激活码校验 / 续期、激活记录管理、
 * 安装上报 / 心跳 / 查询 / 删除。
 *
 * 从 server.js 抽出（拆分巨型单体）。
 *
 * @param {import('express').Express} app
 * @param {object} deps
 */

module.exports = function registerActivateInstallRoutes(app, deps) {
  const {
    db, requireAuth, getClientIp, checkPublicEndpointRateLimit, writeOperationLog,
    parseDurationToDays, calculateSlidingWindowExpiry,
    isValidMacAddress, isValidEmail, isValidActivationCode, ACTIVATION_STATUS
  } = deps;
  app.post('/api/activate', async (req, res) => {
    try {
      const { activationCode, macAddress, userName, userEmail } = req.body;
      const clientIp = getClientIp(req);
  
      // 1. 校验
      if (!activationCode) return res.status(400).json({ error: '请输入激活码' });
      if (!isValidActivationCode(activationCode)) {
        writeOperationLog('ACTIVATE_FAILED', 'unknown', 'Invalid format');
        return res.status(400).json({ error: '激活码格式无效' });
      }
      if (macAddress && !isValidMacAddress(macAddress)) {
        return res.status(400).json({ error: 'MAC 地址格式无效' });
      }
      if (userEmail && !isValidEmail(userEmail)) {
        return res.status(400).json({ error: '邮箱格式无效' });
      }
  
      writeOperationLog('ACTIVATE_ATTEMPT', `IP: ${clientIp}`, `Email: ${userEmail || 'N/A'}`);
  
      // 2. 查激活码
      const codeRecord = await db.findOrderItemCodeByCode(activationCode);
      if (!codeRecord) {
        return res.status(404).json({ error: '激活码无效' });
      }
  
      // 3. 检查是否已使用
      if (codeRecord.isActivated) {
        return res.status(400).json({ error: '该激活码已使用，每个激活码仅可使用一次' });
      }
  
      // 4. 检查订单状态
      if (codeRecord.orderStatus !== 'paid' && codeRecord.orderStatus !== 'completed') {
        return res.status(400).json({ error: '订单未支付' });
      }
  
      // 5. 查订单用户
      const orderUserRows = await db.query("SELECT username, email FROM users WHERE id = ?", [codeRecord.orderUserId]);
      if (orderUserRows.length === 0) return res.status(400).json({ error: '订单用户不存在' });
      const orderUser = orderUserRows[0];
  
      // 6. 校验邮箱一致性（强制：userEmail 与 orderUser.email 必须同时提供且匹配）
      //    修复 S1：原来 `if (userEmail && orderUser.email && ...)` 在任一为空时静默跳过
      //    → 攻击者拿到有效激活码后不传 userEmail 即可绕过反钓鱼保护
      if (!userEmail || !orderUser.email || userEmail.toLowerCase() !== orderUser.email.toLowerCase()) {
        writeOperationLog('ACTIVATE_FAILED', `IP: ${clientIp}`, `Email mismatch: provided=${userEmail ? 'yes' : 'no'}, orderEmail=${orderUser.email ? 'yes' : 'no'}`);
        return res.status(403).json({ error: '邮箱与购买账户不一致' });
      }
  
      // 7. 查 user_software_status（必须先安装）
      const effectiveUserName = orderUser.username;
      const status = await db.getUserSoftwareStatus(effectiveUserName, codeRecord.productShortName);
      if (!status) {
        return res.status(400).json({ error: '请先安装软件后再激活' });
      }
  
      // 8. 原子标记 code 已用：只在 is_activated=0 时才更新，返回受影响行数
      const markResult = await db.query(
        "UPDATE order_item_codes SET is_activated = 1, activated_at = NOW(), activated_by_user = ?, activated_by_mac = ? WHERE id = ? AND is_activated = 0",
        [effectiveUserName, macAddress || '', codeRecord.id]
      );
      if (!markResult.affectedRows) {
        return res.status(400).json({ error: '激活码已被使用' });
      }
  
      // 9. 调用 db.addUserSoftwareActivation 写 USS (sliding add)
      const activationResult = await db.addUserSoftwareActivation(
        effectiveUserName,
        codeRecord.productShortName,
        codeRecord.durationDays
      );
  
      // 10. 写 activations 历史
      await db.query(
        `INSERT INTO activations (user_name, organization, email, software_name, mac_address, install_date, activate_date, expire_date, activation_key, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')`,
        [
          effectiveUserName,
          '',
          userEmail || orderUser.email,
          codeRecord.productShortName,
          macAddress || '',
          new Date().toISOString().split('T')[0],
          new Date().toISOString().split('T')[0],
          new Date(activationResult.expireDate).toISOString().split('T')[0],
          activationCode
        ]
      );
  
      // 11. 写 activation_logs
      await db.query(
        "INSERT INTO activation_logs (mac_address, software_name, activation_key, status, ip) VALUES (?, ?, ?, ?, ?)",
        [
          macAddress || '',
          codeRecord.productShortName,
          activationCode,
          activationResult.isRenewal ? 'RENEWAL' : 'SUCCESS',
          clientIp
        ]
      );
  
      // 12. 返回
      res.json({
        success: true,
        message: activationResult.isRenewal ? '续期成功' : '激活成功',
        softwareName: codeRecord.productShortName,
        duration: codeRecord.durationDays,
        totalDays: codeRecord.durationDays,
        activateDate: new Date().toISOString(),
        expireDate: new Date(activationResult.expireDate).toISOString(),
        isRenewal: activationResult.isRenewal
      });
  
      writeOperationLog('ACTIVATE', userEmail || 'N/A', `Code: ${activationCode.substring(0,4)}***, Software: ${codeRecord.productShortName}`);
    } catch (e) {
      console.error('Activate error:', e);
      res.status(500).json({ error: '激活失败，请稍后重试' });
    }
  });
  
  // 获取所有激活记录（管理员）
  // 修复 I17: 旧实现全表 getAllActivations + 每条 N+1 findOrderByActivationCode。
  // 加 limit/offset 防 1000+ 记录时单请求 3000+ query。
  //
  // 响应形态：仍是**数组**（public/admin-activations.html 与 admin-overview.html
  // 都按数组消费），总数放在响应头 X-Total-Count 里。
  app.get('/api/activations', requireAuth, async (req, res) => {
    try {
      const limit = Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 100));
      const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
      const activations = await db.getAllActivations({ limit, offset });

      // 丰富每条激活记录，关联订单信息计算过期日期
      const enrichedActivations = await Promise.all(activations.map(async (activation) => {
        // 后台页面按 userEmail 渲染，库里那列叫 email —— 两个字段都给。
        const result = { ...activation, userEmail: activation.email };

        const today = new Date();
        let orderInfo = null;

        // 如果有激活码，查找对应订单并使用滑动窗口模型计算过期日期
        if (activation.activationKey) {
          const order = await db.findOrderByActivationCode(activation.activationKey);
          if (order && Array.isArray(order.items) && order.items.length > 0) {
            const firstItem = order.items[0];
            const duration = firstItem.duration || '永久授权';
            const purchasedDays = parseDurationToDays(duration);

            // 获取当前 installations 表中的有效期（用于滑动窗口计算）
            let existingInstallation = null;

            // 尝试获取安装记录
            if (activation.macAddress) {
              existingInstallation = await db.getInstallationByMacAndSoftware(activation.macAddress, activation.softwareName);
            }
            if (!existingInstallation && order.userId) {
              const user = await db.getUserById(order.userId);
              if (user && user.email) {
                existingInstallation = await db.getExistingInstallation(activation.softwareName, user.email);
              }
            }

            // 使用滑动窗口模型计算过期日期
            const { expireDate: calculatedExpireDate, isRenewal } = calculateSlidingWindowExpiry(
              existingInstallation ? existingInstallation.expireDate : null,
              purchasedDays,
              today
            );

            const isExpired = calculatedExpireDate < today;

            orderInfo = {
              softwareName: firstItem.name,
              duration: duration,
              totalDays: purchasedDays,
              paidDate: order.paidAt ? new Date(order.paidAt).toISOString() : null,
              paidAt: order.paidAt,
              calculatedExpireDate: calculatedExpireDate.toISOString(),
              isExpired: isExpired,
              isRenewal: isRenewal,
              remainingDays: Math.max(0, Math.ceil((calculatedExpireDate - today) / (24 * 60 * 60 * 1000)))
            };
          }
        }

        // 兜底：关联不到订单时，用激活记录自己存的到期日作为权威值 ——
        // 页面要的是「后端算好的权威到期日与剩余天数」，不能因为没有订单就缺字段。
        if (!orderInfo) {
          const stored = activation.expireDate ? new Date(activation.expireDate) : null;
          const expireDate = stored && !Number.isNaN(stored.getTime()) ? stored : null;
          orderInfo = {
            softwareName: activation.softwareName,
            duration: null,
            totalDays: null,
            paidDate: null,
            paidAt: null,
            calculatedExpireDate: expireDate ? expireDate.toISOString() : null,
            isExpired: expireDate ? expireDate < today : false,
            isRenewal: false,
            remainingDays: expireDate
              ? Math.max(0, Math.ceil((expireDate - today) / (24 * 60 * 60 * 1000)))
              : 0
          };
        }

        result.orderInfo = orderInfo;
        return result;
      }));

      // 总条数：数组形态放不进 body，用响应头告诉前端（X-Total-Count）。
      const total = await db.getActivationsCount();
      res.set('X-Total-Count', String(total));
      res.json(enrichedActivations);
    } catch (error) {
      console.error('Error fetching activations:', error);
      res.status(500).json({ error: '获取激活记录失败' });
    }
  });
  
  // 更新激活状态（管理员）
  app.put('/api/activations/:id', requireAuth, async (req, res) => {
    try {
      const { id } = req.params;
      const { status } = req.body || {};

      if (!Object.values(ACTIVATION_STATUS).includes(status)) {
        return res.status(400).json({ error: '无效的状态' });
      }

      const activation = await db.updateActivationStatus(id, status);
      if (!activation) {
        return res.status(404).json({ error: '激活记录不存在' });
      }

      res.json(activation);
    } catch (error) {
      console.error('Error updating activation status:', error);
      res.status(500).json({ error: '更新激活状态失败' });
    }
  });

  // 删除激活记录（需登录）
  app.delete('/api/activations/:id', requireAuth, async (req, res) => {
    try {
      const { id } = req.params;
      const activation = await db.getActivation(id);
      if (!activation) {
        return res.status(404).json({ error: '激活记录不存在' });
      }
      await db.deleteActivation(id);
      res.json({ success: true });
    } catch (error) {
      console.error('Error deleting activation:', error);
      res.status(500).json({ error: '删除激活记录失败' });
    }
  });
  
  // ============ API路由 - 安装记录 ============
  
  // 提交安装注册（公开）
  app.post('/api/install', checkPublicEndpointRateLimit, async (req, res) => {
    try {
      const { userName, userEmail, softwareName, organization, macAddress } = req.body;
      const clientIp = getClientIp(req);
  
      if (!userName || !userEmail || !softwareName) {
        return res.status(400).json({ error: '用户名、邮箱、软件名必填' });
      }
  
      // 查产品 short_name
      const product = await db.getProductByShortName(softwareName);
      if (!product) {
        return res.status(400).json({ error: '软件不存在' });
      }
  
      writeOperationLog('INSTALL_ATTEMPT', `IP: ${clientIp}`, `Software: ${softwareName}, User: ${userEmail}`);
  
      // 写 user_software_status (幂等 UPSERT)
      const status = await db.addUserSoftwareInstall(userName, product.shortName);
  
      res.json({
        success: true,
        firstRun: status.firstRun,
        status: 'installed',
        softwareName: product.shortName
      });
  
      writeOperationLog('INSTALL', userEmail, `Software: ${product.shortName}`);
    } catch (e) {
      console.error('Install error:', e);
      res.status(500).json({ error: '安装记录失败' });
    }
  });
  
  // 软件心跳（公开）— 客户端轮询查询 device_software_expire 状态，用于核对
  app.post('/api/heartbeat', checkPublicEndpointRateLimit, async (req, res) => {
    try {
      const { softwareShortName, macAddress } = req.body;
      if (!softwareShortName || !macAddress) {
        return res.status(400).json({ error: 'softwareShortName 和 macAddress 必填' });
      }
      const records = await db.heartbeatDevice(softwareShortName, macAddress);
      res.json({
        found: records.length > 0,
        count: records.length,
        softwareShortName,
        macAddress,
        records
      });
    } catch (e) {
      console.error('Heartbeat error:', e);
      res.status(500).json({ error: '心跳查询失败' });
    }
  });
  
  
  // 获取所有安装记录（管理员）
  app.get('/api/installs', requireAuth, async (req, res) => {
    try {
      // 支持分页：后台安装管理页要显示总条数，否则一次性拉全表。
      // 响应仍是数组（保持旧调用方兼容），总数放在 X-Total-Count 响应头。
      // 注意：不传 limit 时保持旧行为（返回全部）——
      // 概览页用「数组长度」当安装总数，分页默认开启会让那个统计偏小。
      const rawLimit = parseInt(req.query.limit, 10);
      const limit = Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.min(500, rawLimit)
        : null;
      const rawOffset = parseInt(req.query.offset, 10);
      const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? rawOffset : 0;
      const keyword = typeof req.query.keyword === 'string' ? req.query.keyword.trim() : '';

      const [installations, total] = await Promise.all([
        db.getAllInstallations(limit === null ? { keyword } : { limit, offset, keyword }),
        db.countInstallations({ keyword })
      ]);
      res.set('X-Total-Count', String(total));
      res.json(installations);
    } catch (error) {
      console.error('Error fetching installations:', error);
      res.status(500).json({ error: '获取安装记录失败' });
    }
  });

  // 获取单个安装记录（管理员）
  app.get('/api/installs/:id', requireAuth, async (req, res) => {
    try {
      const installation = await db.getInstallationById(req.params.id);
      if (!installation) {
        return res.status(404).json({ error: '安装记录不存在' });
      }
      res.json(installation);
    } catch (error) {
      console.error('Error fetching installation:', error);
      res.status(500).json({ error: '获取安装记录失败' });
    }
  });

  // 删除安装记录（管理员）
  app.delete('/api/installs/:id', requireAuth, async (req, res) => {
    try {
      const { id } = req.params;
      const result = await db.deleteInstallation(id);
      if (!result) {
        return res.status(404).json({ error: '安装记录不存在' });
      }
      res.json({ success: true, message: '删除成功' });
    } catch (error) {
      console.error('Error deleting installation:', error);
      res.status(500).json({ error: '删除安装记录失败' });
    }
  });
  
  // ============ API路由 - 产品 ============
  
  // 公开：产品列表页
};
