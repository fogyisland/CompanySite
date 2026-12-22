'use strict';

/**
 * 技术支持工单路由：提交（公开）、列表 / 详情 / 回复 / 改状态（管理员）。
 *
 * 从 server.js 抽出（拆分巨型单体）。依赖全部由调用方注入，
 * 不 require server.js，避免循环依赖。
 *
 * @param {import('express').Express} app
 * @param {{db: object, requireAuth: Function, sendEmail: Function,
 *          escapeHtml: Function, normalizeSupportPriority: Function}} deps
 */

/** 工单状态白名单（与数据库 status 列的取值一致）。 */
const SUPPORT_STATUSES = Object.freeze(['open', 'replied', 'resolved', 'closed']);

module.exports = function registerSupportRoutes(app, deps) {
  const { db, requireAuth, sendEmail, escapeHtml, normalizeSupportPriority } = deps;

  // ============ API路由 - 技术支持工单 ============

  // 提交技术支持工单（公开）
  app.post('/api/support', async (req, res) => {
    try {
      const { subject, description, userName, userEmail, userPhone, priority } = req.body || {};

      if (!subject || !description || !userName || !userEmail) {
        return res.status(400).json({ error: '请填写必填字段' });
      }

      // 优先级收敛到白名单（high / normal / low）。
      // 这个接口是**匿名可访问**的，而优先级过去是原样入库的，
      // 后台页面又把它拼进 class 属性 —— 匿名访客等于能在后台页面上执行脚本。
      const safePriority = normalizeSupportPriority(priority);

      const ticket = await db.createSupportTicket({
        subject,
        description,
        userName,
        userEmail,
        userPhone,
        priority: safePriority
      });

      // 通知管理员
      const settings = await db.getSettings();
      if (settings.adminEmail && settings.smtp?.host) {
        sendEmail({
          from: settings.smtp.from || settings.smtp.user,
          to: settings.adminEmail,
          subject: `【技术支持工单】#${ticket.id} - ${escapeHtml(subject)}`,
          html: `
            <h2>新的技术支持工单</h2>
            <table style="border-collapse: collapse; width: 100%;">
              <tr style="border-bottom: 1px solid #ddd;">
                <td style="padding: 8px; font-weight: bold;">工单编号</td>
                <td style="padding: 8px;">#${ticket.id}</td>
              </tr>
              <tr style="border-bottom: 1px solid #ddd;">
                <td style="padding: 8px; font-weight: bold;">主题</td>
                <td style="padding: 8px;">${escapeHtml(subject)}</td>
              </tr>
              <tr style="border-bottom: 1px solid #ddd;">
                <td style="padding: 8px; font-weight: bold;">提交人</td>
                <td style="padding: 8px;">${escapeHtml(userName)}</td>
              </tr>
              <tr style="border-bottom: 1px solid #ddd;">
                <td style="padding: 8px; font-weight: bold;">邮箱</td>
                <td style="padding: 8px;">${escapeHtml(userEmail)}</td>
              </tr>
              <tr style="border-bottom: 1px solid #ddd;">
                <td style="padding: 8px; font-weight: bold;">电话</td>
                <td style="padding: 8px;">${escapeHtml(userPhone) || '-'}</td>
              </tr>
              <tr style="border-bottom: 1px solid #ddd;">
                <td style="padding: 8px; font-weight: bold;">优先级</td>
                <td style="padding: 8px;">${safePriority === 'high' ? '高' : safePriority === 'low' ? '低' : '普通'}</td>
              </tr>
              <tr>
                <td style="padding: 8px; font-weight: bold;">问题描述</td>
                <td style="padding: 8px;">${escapeHtml(description)}</td>
              </tr>
            </table>
            <p style="margin-top: 20px;"><a href="http://${settings.ssl?.domain || 'localhost:' + (process.env.PORT || 15000)}/admin/support" style="background: #133c8a; color: white; padding: 10px 20px; text-decoration: none; border-radius: 4px;">查看工单</a></p>
          `
        });
      }

      res.status(201).json({ success: true, ticket });
    } catch (error) {
      console.error('Error creating support ticket:', error);
      res.status(500).json({ error: '提交工单失败' });
    }
  });

  // 获取所有工单（需管理员）
  app.get('/api/support', requireAuth, async (req, res) => {
    try {
      const tickets = await db.getAllSupportTickets();
      res.json(tickets);
    } catch (error) {
      console.error('Error fetching support tickets:', error);
      res.status(500).json({ error: '获取工单列表失败' });
    }
  });

  // 获取单个工单（需管理员）
  app.get('/api/support/:id', requireAuth, async (req, res) => {
    try {
      const ticket = await db.getSupportTicketById(req.params.id);
      if (!ticket) {
        return res.status(404).json({ error: '工单不存在' });
      }
      res.json(ticket);
    } catch (error) {
      console.error('Error fetching support ticket:', error);
      res.status(500).json({ error: '获取工单失败' });
    }
  });

  // 回复工单（需管理员）
  //
  // 回复本身就是状态变化：open → replied；请求里显式带上 isResolved 时 → resolved。
  // 状态与回复内容在同一条 UPDATE 里落库（见 db.addSupportTicketReply），
  // 不会出现「回复写进去了但状态还是 open」的中间态。
  app.post('/api/support/:id/reply', requireAuth, async (req, res) => {
    try {
      const { content, isResolved } = req.body || {};

      if (!content) {
        return res.status(400).json({ error: '回复内容不能为空' });
      }
      if (typeof content !== 'string' || content.length > 10000) {
        return res.status(400).json({ error: '回复内容长度必须在 1-10000 字符之间' });
      }
      // 修复 S8：转义 content 防邮件客户端 XSS（admin 被劫持后可注入钓鱼链接）
      const safeContent = escapeHtml(content);

      const ticket = await db.getSupportTicketById(req.params.id);
      if (!ticket) {
        return res.status(404).json({ error: '工单不存在' });
      }

      const reply = {
        content,
        adminName: '技术支持团队',
        // 显式标记发言人身份：后台工单详情要按「谁说的」区分气泡，
        // 以前只能靠 adminName 猜 —— 而所有回复都写死 adminName，
        // 用户自己的回复会被渲染成管理员气泡。
        isAdmin: true,
        isResolved: Boolean(isResolved)
      };

      // 已关闭的工单不因为一次回复被重新打开；其余按「已回复」流转。
      let nextStatus;
      if (isResolved === true) {
        nextStatus = 'resolved';
      } else if (ticket.status === 'closed') {
        nextStatus = 'closed';
      } else {
        nextStatus = 'replied';
      }

      const updatedTicket = await db.addSupportTicketReply(req.params.id, reply, nextStatus);
      if (!updatedTicket) {
        return res.status(404).json({ error: '工单不存在' });
      }

      // 发送邮件通知用户
      const settings = await db.getSettings();
      if (ticket.userEmail && settings.smtp?.host) {
        sendEmail({
          from: settings.smtp.from || settings.smtp.user,
          to: ticket.userEmail,
          subject: `【博铭科技】您的技术支持工单 #${ticket.id} 已有新回复`,
          html: `
            <h2>尊敬的用户您好，</h2>
            <p>您提交的技术支持工单 <strong>#${ticket.id} - ${ticket.subject}</strong> 已有新的回复：</p>
            <div style="background: #f8f9fa; padding: 20px; border-radius: 8px; margin: 20px 0;">
              ${safeContent}
            </div>
            <p>如有任何问题，请随时联系我们。</p>
            <p style="margin-top: 30px;">博铭科技 技术支持团队</p>
          `
        });
      }

      res.json({ success: true, ticket: updatedTicket });
    } catch (error) {
      console.error('Error replying support ticket:', error);
      res.status(500).json({ error: '回复工单失败' });
    }
  });

  // 更新工单状态（需管理员）
  //
  // 后台页面要加「状态下拉」用的就是这个端点：状态在白名单内才允许改。
  app.put('/api/support/:id/status', requireAuth, async (req, res) => {
    try {
      const { status } = req.body || {};

      if (!SUPPORT_STATUSES.includes(status)) {
        return res.status(400).json({ error: '无效的状态' });
      }

      const ticket = await db.updateSupportTicketStatus(req.params.id, status);
      if (!ticket) {
        return res.status(404).json({ error: '工单不存在' });
      }

      res.json(ticket);
    } catch (error) {
      console.error('Error updating support ticket status:', error);
      res.status(500).json({ error: '更新工单状态失败' });
    }
  });
};
