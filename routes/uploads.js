'use strict';

/**
 * 订阅、邮件群发与文件上传路由（产品图 / 软件包 / 文档图）。
 *
 * 从 server.js 抽出（拆分巨型单体）。
 *
 * @param {import('express').Express} app
 * @param {object} deps
 */

const path = require('path');
const fs = require('fs');

module.exports = function registerUploadRoutes(app, deps) {
  const {
    requireAuth, db, uploadSoftware, multerErrorResponder,
    SOFTWARE_DELETABLE_EXTENSIONS, IMAGE_DELETABLE_EXTENSIONS
  } = deps;
  app.post('/api/subscribe', async (req, res) => {
    const { email } = req.body;
  
    if (!email || !email.includes('@')) {
      return res.status(400).json({ error: '请输入有效的邮箱地址' });
    }
  
    try {
      await db.runQuery("INSERT INTO subscribers (email) VALUES (?)", [email]);
      res.json({ success: true, message: '订阅成功！' });
    } catch (e) {
      if (e.code === 'ER_DUP_ENTRY' || e.message.includes('UNIQUE constraint failed')) {
        res.status(400).json({ error: '该邮箱已订阅' });
      } else {
        res.status(500).json({ error: '订阅失败' });
      }
    }
  });
  
  // 获取订阅者列表（需登录）
  app.get('/api/subscribers', requireAuth, async (req, res) => {
    const result = await db.dbQuery("SELECT * FROM subscribers WHERE subscribed = 1 ORDER BY created_at DESC");
    const subscribers = result.values.map(row => {
      const obj = {};
      result.columns.forEach((col, i) => obj[col] = row[i]);
      return obj;
    });
    res.json(subscribers);
  });
  
  // 发送邮件给订阅者（需登录）
  app.post('/api/send-email', requireAuth, async (req, res) => {
    const { subject, content, confirm } = req.body;
  
    if (!subject || !content) {
      return res.status(400).json({ error: '请填写邮件主题和内容' });
    }
    // 修复 S7：长度限制 + 二次确认防误发/防滥用
    if (typeof subject !== 'string' || subject.length > 200) {
      return res.status(400).json({ error: '主题长度必须在 1-200 字符之间' });
    }
    if (typeof content !== 'string' || content.length > 50000) {
      return res.status(400).json({ error: '内容长度必须在 1-50000 字符之间（~50KB）' });
    }
    if (confirm !== 'SEND') {
      return res.status(400).json({ error: '请确认发送：需传 confirm="SEND"', requireConfirm: true });
    }
  
    const result = await db.dbQuery("SELECT email FROM subscribers WHERE subscribed = 1");
    const emails = result.values.map(row => row[0]);
  
    // 保存邮件到文件供发送
    const emailDir = path.join(__dirname, '..', 'data', 'emails');
    if (!fs.existsSync(emailDir)) {
      fs.mkdirSync(emailDir, { recursive: true });
    }
  
    const emailData = {
      id: Date.now(),
      subject,
      content,
      recipients: emails,
      createdAt: new Date().toISOString()
    };
  
    const emailFile = path.join(emailDir, `email-${emailData.id}.json`);
    fs.writeFileSync(emailFile, JSON.stringify(emailData, null, 2));
  
    res.json({ success: true, message: `邮件已保存，准备发送给 ${emails.length} 位订阅者` });
  });
  
  // 安全删除：把客户端传来的 filename 限制在 dir 之内，且校验扩展名。
  // path.join 会规范化 `..`，因此 filename 必须先经过 path.basename 剥离目录部分，
  // 再用 path.resolve 校验最终路径确实仍位于 dir 之内（防目录穿越）。
  function safeUnlinkInDir(dir, filename, allowedExts) {
    if (typeof filename !== 'string' || filename.length === 0) {
      return { error: 'INVALID_NAME' };
    }
  
    // 剥离任何目录分隔符成分，只保留纯文件名
    const baseName = path.basename(filename);
    if (baseName.length === 0 || baseName === '.' || baseName === '..') {
      return { error: 'INVALID_NAME' };
    }
  
    const ext = path.extname(baseName).toLowerCase();
    if (!allowedExts.includes(ext)) {
      return { error: 'INVALID_EXT' };
    }
  
    // 双重防护：resolve 后必须仍以 dir + 分隔符 开头
    const resolvedDir = path.resolve(dir);
    const target = path.resolve(resolvedDir, baseName);
    if (target !== resolvedDir && !target.startsWith(resolvedDir + path.sep)) {
      return { error: 'INVALID_NAME' };
    }
  
    if (!fs.existsSync(target)) {
      return { error: 'NOT_FOUND' };
    }
  
    try {
      fs.unlinkSync(target);
      return { success: true };
    } catch (err) {
      console.error('[safeUnlink] 删除失败:', { target, error: err.message });
      return { error: 'DELETE_FAILED' };
    }
  }
  
  // 删除产品描述图片
  app.delete('/api/upload-product-image', requireAuth, (req, res) => {
    const { filename } = req.body;
    if (!filename) {
      return res.status(400).json({ error: '缺少文件名' });
    }
  
    const result = safeUnlinkInDir(
      path.join(__dirname, '..', 'public', 'uploads', 'products'),
      filename,
      IMAGE_DELETABLE_EXTENSIONS
    );
  
    if (result.error === 'INVALID_NAME') {
      return res.status(400).json({ error: '文件名不合法' });
    }
    if (result.error === 'INVALID_EXT') {
      return res.status(400).json({ error: '仅允许删除图片文件' });
    }
    if (result.error === 'NOT_FOUND') {
      return res.status(404).json({ error: '文件不存在' });
    }
    if (result.error === 'DELETE_FAILED') {
      return res.status(500).json({ error: '删除失败' });
    }
  
    res.json({ success: true });
  });
  
  // 上传软件文件
  app.post('/api/upload-software', requireAuth, uploadSoftware.single('software'), multerErrorResponder('500MB'), (req, res) => {
    if (!req.file) {
      return res.status(400).json({ error: '没有上传文件' });
    }
  
    const fileInfo = {
      path: '/uploads/software/' + req.file.filename,
      filename: req.file.filename,
      originalName: req.file.originalname,
      size: req.file.size
    };
    res.json(fileInfo);
  });
  
  // 删除软件文件
  app.delete('/api/upload-software', requireAuth, (req, res) => {
    const { filename } = req.body;
    if (!filename) {
      return res.status(400).json({ error: '缺少文件名' });
    }
  
    const result = safeUnlinkInDir(
      path.join(__dirname, '..', 'public', 'uploads', 'software'),
      filename,
      SOFTWARE_DELETABLE_EXTENSIONS
    );
  
    if (result.error === 'INVALID_NAME') {
      return res.status(400).json({ error: '文件名不合法' });
    }
    if (result.error === 'INVALID_EXT') {
      return res.status(400).json({ error: '不允许的文件类型' });
    }
    if (result.error === 'NOT_FOUND') {
      return res.status(404).json({ error: '文件不存在' });
    }
    if (result.error === 'DELETE_FAILED') {
      return res.status(500).json({ error: '删除失败' });
    }
  
    res.json({ success: true });
  });
  
  // ============ API路由 - 设置 ============
  
  // 获取网站设置
};
