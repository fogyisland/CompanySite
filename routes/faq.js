'use strict';

/**
 * FAQ 路由：公开列表/详情，管理员增删改。
 *
 * 从 server.js 抽出（拆分巨型单体）。
 *
 * @param {import('express').Express} app
 * @param {{db: object, requireAuth: Function}} deps
 */

module.exports = function registerFaqRoutes(app, deps) {
  const { db, requireAuth } = deps;
  app.get('/api/faqs', async (req, res) => {
    const faqs = await db.getAllFaqs();
    res.json(faqs);
  });
  
  // 获取单个FAQ
  app.get('/api/faqs/:id', async (req, res) => {
    const faq = await db.getFaqById(req.params.id);
    if (!faq) {
      return res.status(404).json({ error: 'FAQ not found' });
    }
    res.json(faq);
  });
  
  // 添加FAQ（需登录）
  app.post('/api/faqs', requireAuth, async (req, res) => {
    const { question, answer, sortOrder } = req.body;
  
    if (!question || !answer) {
      return res.status(400).json({ error: '问题和答案不能为空' });
    }
  
    const newFaq = await db.addFaq({ question, answer, sortOrder });
    res.status(201).json(newFaq);
  });
  
  // 更新FAQ（需登录）
  app.put('/api/faqs/:id', requireAuth, async (req, res) => {
    const { question, answer, sortOrder } = req.body;
  
    const updates = {};
    if (question) updates.question = question;
    if (answer) updates.answer = answer;
    if (sortOrder !== undefined) updates.sortOrder = sortOrder;
  
    const updated = await db.updateFaq(req.params.id, updates);
    if (!updated) {
      return res.status(404).json({ error: 'FAQ not found' });
    }
    res.json(updated);
  });
  
  // 删除FAQ（需登录）
  app.delete('/api/faqs/:id', requireAuth, async (req, res) => {
    const deleted = await db.deleteFaq(req.params.id);
    if (!deleted) {
      return res.status(404).json({ error: 'FAQ not found' });
    }
    res.json({ success: true });
  });
};
