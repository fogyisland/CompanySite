'use strict';

/**
 * 用户认证与账号路由：登录 / 登出 / 注册 / 邮箱验证 / 忘记密码 / 个人资料 / 我的软件。
 *
 * 从 server.js 抽出（拆分巨型单体）。限流器、会话版本、登录尝试表等
 * 共享状态由调用方注入（同一个对象引用），不在这里另起一份。
 *
 * @param {import('express').Express} app
 * @param {object} deps
 */

const crypto = require('crypto');

module.exports = function registerAuthRoutes(app, deps) {
  const {
    db, requireUserAuth, getClientIp, checkLoginRateLimit, writeLoginLog,
    clearLoginAttempts, loginAttempts, currentSessionVersion, sendEmail,
    isValidEmail, checkRegisterRateLimit, releaseRegisterRateLimit,
    escapeHtml, writeEmailLog
  } = deps;

  app.post('/api/login', async (req, res) => {
    const clientIp = getClientIp(req);
  
    // 检查是否被锁定或严重警告
    const rateLimit = checkLoginRateLimit(clientIp);
  
    if (rateLimit.critical) {
      writeLoginLog('critical', clientIp, req.body.username, 'REJECTED', 'Critical threshold exceeded');
      return res.status(429).json({
        error: rateLimit.reason
      });
    }
  
    if (rateLimit.blocked) {
      writeLoginLog('alert', clientIp, req.body.username, 'BLOCKED', 'IP is temporarily blocked');
      return res.status(429).json({
        error: rateLimit.reason + '，请 ' + Math.ceil(rateLimit.remainingSeconds / 60) + ' 分钟后再试'
      });
    }
  
    const { username, password } = req.body;
  
    if (!username || !password) {
      writeLoginLog('warn', clientIp, username || 'N/A', 'REJECTED', 'Missing credentials');
      db.addLoginLog(username || 'N/A', clientIp, req.headers['user-agent'] || '', 'REJECTED');
      return res.status(400).json({ error: '请输入邮箱和密码' });
    }
  
    try {
    // 登录标识是邮箱；verifyLogin 对含 @ 的输入按 email 查询。
    // 用户名查询仅用于「历史上从未设置过邮箱」的账号（见下方策略）。
    const user = await db.verifyLogin(username, password);
    const isEmailLogin = String(username).includes('@');
    if (user) {
      // 已绑定邮箱的账号必须用邮箱登录：
      // 用户名登录只留给没有邮箱的存量账号，否则邮箱作为唯一标识形同虚设。
      // 注意这里在密码验证通过之后才提示，避免泄露「某用户名是否存在」。
      if (!isEmailLogin && user.email && user.email.trim() !== '') {
        writeLoginLog('warn', clientIp, username, 'REJECTED', 'Username login disabled: account has email');
        db.addLoginLog(username, clientIp, req.headers['user-agent'] || '', 'REJECTED:请用邮箱登录');
        return res.status(400).json({ error: '该账号已绑定邮箱，请使用邮箱登录' });
      }
      // 邮箱验证校验（仅限非管理员且有邮箱的用户）
      const isAdmin = user.is_admin === 1;
      const hasEmail = user.email && user.email.trim() !== '';
      if (!isAdmin && hasEmail && user.email_verified !== 1) {
        writeLoginLog('warn', clientIp, username, 'REJECTED', 'Email not verified');
        db.addLoginLog(username, clientIp, req.headers['user-agent'] || '', 'REJECTED:邮箱未验证');
        return res.status(403).json({ error: '请先完成邮箱验证后再登录' });
      }
  
      clearLoginAttempts(clientIp);
      req.session.userId = user.id;
      req.session.username = user.username;
      req.session.isAdmin = isAdmin;
      req.session.sessionVersion = currentSessionVersion;
      writeLoginLog('info', clientIp, username, 'SUCCESS',
        isAdmin ? 'Admin login successful' : 'User login successful');
      db.addLoginLog(username, clientIp, req.headers['user-agent'] || '', 'SUCCESS');
      res.json({ success: true, isAdmin: isAdmin });
    } else {
      // 登录失败
      const record = loginAttempts.get(clientIp);
      writeLoginLog('warn', clientIp, username, 'FAILED', `Attempts: ${record ? record.count : 1}`);
      db.addLoginLog(username, clientIp, req.headers['user-agent'] || '', 'FAILED');
      res.status(401).json({
        error: isEmailLogin ? '邮箱或密码错误' : '用户名或密码错误',
        remainingAttempts: rateLimit.remaining > 0 ? rateLimit.remaining : 0
      });
    }
    } catch (err) {
      console.error('[LOGIN] DB error during verifyLogin:', err.message);
      writeLoginLog('alert', clientIp, username, 'ERROR', `DB error: ${err.code || err.message}`);
      if (!res.headersSent) {
        res.status(500).json({ error: '登录服务暂时不可用，请稍后重试' });
      }
    }
  });
  
  // 登出（GET 重定向到登录页）
  app.get('/logout', (req, res) => {
    req.session.destroy();
    res.redirect('/login');
  });
  
  // 统一身份查询（合并登录后）— 扩展 email 用于侧栏头像
  app.get('/api/auth/me', async (req, res) => {
    if (!req.session?.userId) {
      return res.json({
        loggedIn: false,
        isUser: false,
        isAdmin: false,
        userId: null,
        username: null,
        email: null
      });
    }
    try {
      const user = await db.getUserById(req.session.userId);
      if (!user) {
        return res.json({
          loggedIn: false,
          isUser: false,
          isAdmin: false,
          userId: null,
          username: null,
          email: null
        });
      }
      // 管理员身份以数据库为准，而不是会话里的旧标记：
      // 账号被降权后，旧会话（最长 30 天）里的 isAdmin=true 不能继续生效，
      // 否则用户中心仍会显示「管理后台」入口、后台接口也仍会放行。
      const isAdmin = user.isAdmin === true;
      if (req.session.isAdmin !== isAdmin) {
        req.session.isAdmin = isAdmin; // 顺手纠正会话，后续请求立即一致
      }
      res.json({
        loggedIn: true,
        isUser: !!req.session.userId,
        isAdmin,
        userId: user.id,
        username: user.username,
        email: user.email || null
      });
    } catch (err) {
      console.error('[AUTH/ME] error:', err.message);
      res.status(500).json({ loggedIn: false, error: 'Internal error' });
    }
  });
  
  // ============ API路由 - 用户 ============
  
  // 用户注册
  app.post('/api/user/register', async (req, res) => {
    const { username, password, email, realName, company, phone } = req.body;
    const clientIp = getClientIp(req);
  
    if (!username || !password) {
      return res.status(400).json({ error: '用户名和密码不能为空' });
    }
  
    if (password.length < 8) {
      return res.status(400).json({ error: '密码至少 8 位' });
    }
  
    if (!realName && !company) {
      return res.status(400).json({ error: '姓名或公司名称至少填写一项' });
    }
  
    if (!email) {
      return res.status(400).json({ error: '请填写邮箱' });
    }

    if (!isValidEmail(email)) {
      return res.status(400).json({ error: '邮箱格式无效' });
    }
  
    // 注册限流：全局 apiRateLimit 是 100 次/秒，对建号这种写操作形同虚设。
    // 检查放在任何 DB 访问之前 —— 被限流的请求不碰库，也不写 registration_logs
    // （否则限流器自己就能被拿来放大写库）。
    const registerRate = checkRegisterRateLimit(clientIp);
    if (!registerRate.allowed) {
      return res.status(429).json({
        error: '注册过于频繁，请稍后再试',
        retryAfter: registerRate.retryAfter
      });
    }
  
    // 检查用户名是否已存在
    if (await db.getUserByUsername(username)) {
      releaseRegisterRateLimit(clientIp);
      await db.addRegistrationLog(username, clientIp, req.headers['user-agent'] || '', 'FAILED:用户名已存在');
      return res.status(400).json({ error: '用户名已存在' });
    }
  
    // 检查邮箱是否已存在
    if (email && await db.getUserByEmail(email)) {
      releaseRegisterRateLimit(clientIp);
      await db.addRegistrationLog(username, clientIp, req.headers['user-agent'] || '', 'FAILED:邮箱已被注册');
      return res.status(400).json({ error: '邮箱已被注册' });
    }
  
    // 生成邮箱验证 token
    const verifyToken = crypto.randomUUID();
    const verifyExpiresAt = new Date(Date.now() + 24 * 3600 * 1000);
  
    const newUser = await db.addUser({
      username, password,
      email: email || '',
      realName: realName || '',
      company: company || '',
      phone: phone || '',
      emailVerified: 0,
      emailVerifyToken: verifyToken,
      emailVerifyExpiresAt: verifyExpiresAt
    });
  
    await db.addRegistrationLog(username, clientIp, req.headers['user-agent'] || '', 'SUCCESS');
  
    // 发送验证邮件（不阻塞响应，SMTP 未配置时静默失败）
    if (email) {
      const verifyUrl = `${req.protocol}://${req.get('host')}/verify-email?token=${verifyToken}`;
      sendEmail({
        to: email,
        subject: '请验证您的邮箱',
        text: `请点击链接完成验证（24 小时内有效）：\n${verifyUrl}`
      }).catch(err => {
        console.error('Verify email send error:', err);
      });
    }
  
    res.status(201).json({
      success: true,
      userId: newUser,
      message: email ? '请在 24 小时内查收邮件完成验证' : '注册成功（无邮箱，无需验证）'
    });
  });
  
  // 邮箱验证
  app.get('/verify-email', async (req, res) => {
    try {
      const { token } = req.query;
      if (!token) return res.status(400).send('链接无效');
  
      const user = await db.getUserByEmailVerifyToken(token);
      if (!user) return res.status(400).send('链接无效或已使用');
  
      if (user.emailVerifyExpiresAt && new Date(user.emailVerifyExpiresAt) < new Date()) {
        return res.status(400).send('链接已过期，请重新注册');
      }
  
      await db.markUserEmailVerified(user.id);
  
      res.redirect('/login?verified=1');
    } catch (e) {
      console.error('Verify email error:', e);
      res.status(500).send('验证失败');
    }
  });
  
  // 用户登出
  app.post('/api/user/logout', (req, res) => {
    req.session.userId = null;
    req.session.username = null;
    req.session.isAdmin = null; // 必须一起清：否则下一个登录者会继承管理员标记
    res.json({ success: true });
  });
  
  // 忘记密码 - 发送临时密码
  app.post('/api/user/forgot-password', async (req, res) => {
    const { email } = req.body;
  
    if (!email) {
      return res.status(400).json({ error: '请输入邮箱地址' });
    }
  
    const user = await db.getUserByEmail(email);
    if (!user) {
      // 为防止邮箱枚举攻击，返回成功
      return res.json({ success: true, message: '如果邮箱存在，临时密码已发送' });
    }
  
    // 生成12位临时密码（修复 S5：用 crypto.randomBytes 替代 Math.random，避免 PRNG 预测）
    const tempPassword = crypto.randomBytes(9).toString('base64url').slice(0, 12);
  
    // 更新用户密码
    await db.updateUser(user.id, { password: tempPassword });
  
    // 发送邮件
    const settings = await db.getSettings();
    const sent = await sendEmail({
      from: settings.smtp?.user || '"博铭科技" <noreply@booming.com>',
      to: email,
      subject: '密码重置 - 博铭科技',
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          <h2 style="color: #133c8a;">密码重置</h2>
          <p>您好，${escapeHtml(user.username)}：</p>
          <p>您申请了密码重置，以下是您的新临时密码：</p>
          <div style="background: #f5f5f5; padding: 15px; border-radius: 6px; font-size: 18px; font-weight: bold; text-align: center; margin: 20px 0;">
            ${escapeHtml(tempPassword)}
          </div>
          <p>请使用此临时密码登录后，尽快修改为您的个人密码。</p>
          <p style="color: #d32f2f;">提示：临时密码有效期为24小时。</p>
          <p>如果不是您本人操作，请忽略此邮件。</p>
          <hr style="border: none; border-top: 1px solid #eee; margin: 20px 0;">
          <p style="color: #666; font-size: 12px;">博铭科技</p>
        </div>
      `
    });
  
    if (sent) {
      writeEmailLog('PASSWORD_RESET', email, '密码重置');
    }
  
    res.json({ success: true, message: '如果邮箱存在，临时密码已发送' });
  });
  
  // 获取用户信息
  app.get('/api/user/profile', requireUserAuth, async (req, res) => {
    const user = await db.getUserById(req.session.userId);
    if (!user) {
      return res.status(404).json({ error: '用户不存在' });
    }
    // 不返回密码
    const { password, ...userInfo } = user;
    res.json(userInfo);
  });
  
  // 更新用户信息
  app.put('/api/user/profile', requireUserAuth, async (req, res) => {
    try {
      const { email, phone, password } = req.body;

      const updates = {};
      // 空串视为「不修改」：邮箱现在是登录标识，清空会让人登不进来。
      if (email !== undefined && email !== '') {
        if (!isValidEmail(email)) {
          return res.status(400).json({ error: '邮箱格式无效' });
        }
        const existing = await db.getUserByEmail(email);
        if (existing && existing.id !== req.session.userId) {
          return res.status(400).json({ error: '该邮箱已被其他账号使用' });
        }
        updates.email = email;
      }
      if (phone !== undefined) updates.phone = phone;
      if (password) {
        if (String(password).length < 8) {
          return res.status(400).json({ error: '密码至少 8 位' });
        }
        updates.password = password;
      }

      const updated = await db.updateUser(req.session.userId, updates);
      if (!updated) {
        return res.status(404).json({ error: '用户不存在' });
      }
      // 不返回密码
      const { password: p, ...userInfo } = updated;
      res.json(userInfo);
    } catch (error) {
      console.error('[USER/PROFILE] 更新失败:', error);
      res.status(500).json({ error: '更新失败，请稍后重试' });
    }
  });
  
  // 获取当前用户的安全日志（仅本人）
  app.get('/api/user/security-logs', requireUserAuth, async (req, res) => {
    try {
      const logs = await db.getLoginLogsByUsername(req.session.username, 20);
      res.json({ logs });
    } catch (error) {
      console.error('Error fetching user security logs:', error);
      res.status(500).json({ error: '获取安全日志失败' });
    }
  });
  
  // 获取当前用户的软件状态记录（我的软件）
  app.get('/api/user/software-status', requireUserAuth, async (req, res) => {
    try {
      const userId = req.session.userId;
      const userRows = await db.query("SELECT username FROM users WHERE id = ?", [userId]);
      if (userRows.length === 0) return res.status(404).json({ error: '用户不存在' });
  
      const items = await db.getUserSoftwareStatusByUser(userRows[0].username);
      res.json(items);
    } catch (e) {
      console.error('User software status error:', e);
      res.status(500).json({ error: '获取失败' });
    }
  });
};
