'use strict';

/**
 * 邮件路由：SMTP 配置读取 / 保存、测试发信。
 *
 * 从 server.js 抽出（拆分巨型单体）。订单邮件模板在 routes/orders.js。
 *
 * @param {import('express').Express} app
 * @param {object} deps
 */

const https = require('https');
const nodemailer = require('nodemailer');

module.exports = function registerEmailRoutes(app, deps) {
  const { db, requireAuth, getClientIp, writeLoginLog, writeOperationLog, writeEmailLog } = deps;
  app.get('/api/email/config', requireAuth, async (req, res) => {
    const config = await db.getSmtpConfig();
    res.json(config);
  });
  
  // 更新邮件设置
  app.post('/api/email/config', requireAuth, async (req, res) => {
    const { host, port, user, password, from, secure } = req.body;
  
    const settings = await db.getSettings();
    const existingSmtp = settings.smtp || {};
    settings.smtp = {
      host: host || existingSmtp.host || '',
      port: parseInt(port) || existingSmtp.port || 587,
      user: user || existingSmtp.user || '',
      password: password || existingSmtp.password || '',
      from: from || existingSmtp.from || '',
      secure: secure !== undefined ? secure : (existingSmtp.secure || false)
    };
  
    await db.updateSettings(settings);
    writeLoginLog('info', getClientIp(req), 'admin', 'CONFIG_UPDATE', 'Email settings updated');
    writeOperationLog('EMAIL_CONFIG_UPDATE', 'admin', 'Updated email settings');
    writeEmailLog('CONFIG_UPDATE', 'admin', 'Email configuration updated', true);
  
    res.json({ success: true });
  });
  
  app.post('/api/email/test', requireAuth, async (req, res) => {
    const { to } = req.body;
    const settings = await db.getSettings();
    const email = settings?.smtp;
  
    if (!email.host || !email.user || !email.from) {
      return res.status(400).json({ error: '请先配置邮件设置' });
    }
  
    // 修复 S6：限制 to 只能为登录管理员自己的邮箱或 settings.adminEmail
    //        防止利用生产 SMTP 作为 relay 发钓鱼邮件
    const allowedRecipients = new Set([
      req.session.username,
      settings.adminEmail,
      email.user,
      email.from
    ].filter(Boolean).map(s => s.toLowerCase()));
  
    if (!to) {
      return res.status(400).json({ error: '请输入收件人地址' });
    }
    if (!allowedRecipients.has(to.toLowerCase())) {
      writeOperationLog('EMAIL_TEST_BLOCKED', req.session.username, `Blocked recipient: ${to}`);
      return res.status(403).json({ error: '收件人必须为当前管理员邮箱、adminEmail 或 SMTP 用户' });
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
      await transporter.sendMail({
        from: email.from,
        to: to,
        subject: companyName + ' 邮件测试',
        text: '这是一封来自 ' + companyName + ' 系统的测试邮件。如果您收到此邮件，说明邮件配置正确。',
        html: '<h2>' + companyName + ' 邮件测试</h2><p>这是一封来自 ' + companyName + ' 系统的测试邮件。</p><p>如果您收到此邮件，说明邮件配置正确。</p>'
      });
  
      writeLoginLog('info', getClientIp(req), 'admin', 'EMAIL_TEST', `Test email sent to ${to}`);
      writeEmailLog('TEST_SENT', 'admin', `Test email to ${to}`, true);
      res.json({ success: true, message: '测试邮件发送成功' });
    } catch (error) {
      writeLoginLog('alert', getClientIp(req), 'admin', 'EMAIL_TEST_FAILED', error.message);
      writeEmailLog('TEST_FAILED', 'admin', `Test email failed: ${error.message}`, false);
      // 内部的 SMTP 错误细节只进日志，不回给客户端。
      res.status(500).json({ error: '邮件发送失败，详情请查看服务端日志' });
    }
  });
  
  // ============ API路由 - AI ============
  
  // AI连接测试
};
