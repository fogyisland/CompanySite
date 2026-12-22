'use strict';

/**
 * MCP 管理路由：启用开关、Host 白名单、主令牌生成/轮换、子令牌签发/吊销。
 *
 * 从 server.js 抽出（拆分巨型单体）。依赖由调用方注入，
 * 不 require server.js，避免循环依赖。
 *
 * @param {import('express').Express} app
 * @param {object} deps db / requireAuth / writeOperationLog / MCP_ALLOWED_HOSTS / 令牌原语
 */

module.exports = function registerMcpAdminRoutes(app, deps) {
  const {
    db, requireAuth, writeOperationLog, MCP_ALLOWED_HOSTS,
    SCOPE_READ, SCOPE_WRITE, SCOPE_PRODUCT_READ, SCOPE_PRODUCT_WRITE,
    generateMcpToken, hashMcpToken, getMcpTokenPreview, normalizeMcpScopes, formatMcpScopes
  } = deps;

  const MCP_ALLOWED_HOSTS_MAX = 20;
  
  /** 令牌有效期上限（天）。0 表示永不过期 */
  const MCP_TOKEN_MAX_DAYS = 3650;
  
  /** 令牌默认有效期（天）。给默认过期时间比「永久有效」安全 */
  const MCP_TOKEN_DEFAULT_DAYS = 90;
  
  /**
   * Host 白名单条目校验：只接受纯主机名（不带端口、不带协议）。
   * 带端口或带 scheme 的写法会让 SDK 的 hostname 比对永远失败，
   * 所以在入口就拒掉，并告诉用户正确写法。
   */
  function isValidMcpHostname(value) {
    const text = String(value || '').trim();
    if (!text || text.length > 255) return false;
    // IPv6 字面量：[::1]
    if (text.startsWith('[')) return /^\[[0-9a-fA-F:.]+\]$/.test(text);
    // IPv4
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(text)) {
      return text.split('.').every((part) => Number(part) <= 255);
    }
    // 域名：每段以字母数字开头结尾，中间可含连字符
    return /^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/.test(text);
  }
  
  /** 掩码：只露出头尾（默认前 4 后 4），用于界面识别，不用于复制 */
  function maskSecret(value) {
    const text = String(value || '');
    if (!text) return '';
    if (text.length <= 12) return text.slice(0, 2) + '****';
    return text.slice(0, 4) + '****' + text.slice(-4);
  }
  
  /** 取当前管理员标识（写审计日志用） */
  function getAdminUsername(req) {
    return req.session.userName || req.session.username || 'admin';
  }
  
  /**
   * 取当前生效的 MCP 主令牌。
   *
   * 优先级：后台生成并存进数据库的（settings.mcp_config）> 环境变量 MCP_TOKEN。
   * 环境变量只是存量兼容 —— 后台点了「生成 / 轮换」之后，库里的那份才是权威，
   * 否则后台的轮换按钮会看起来没生效。
   *
   * 主令牌在库里是**明文**：运维需要随时把它复制出来交给 MCP 客户端。
   * 这与 .env 里的 DB_PASSWORD / SESSION_SECRET 是同一风险等级。
   */
  function resolveAdminMasterToken(stored) {
    const fromDb = stored && typeof stored.masterToken === 'string' ? stored.masterToken : '';
    if (fromDb) return { token: fromDb, source: 'database' };
    const fromEnv = typeof process.env.MCP_TOKEN === 'string' ? process.env.MCP_TOKEN : '';
    if (fromEnv) return { token: fromEnv, source: 'env' };
    return { token: '', source: 'none' };
  }
  
  /** 令牌状态：revoked（已吊销）/ expired（已过期）/ active（有效） */
  function getMcpTokenStatus(row) {
    if (row.revoked_at) return 'revoked';
    if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) return 'expired';
    return 'active';
  }
  
  /** DB 行 → 后台展示用的令牌对象（不含 token_hash） */
  function toMcpTokenView(row) {
    return {
      id: Number(row.id),
      name: row.name,
      tokenPrefix: row.token_prefix,
      scopes: String(row.scopes || '').split(',').filter(Boolean),
      createdBy: row.created_by,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      lastUsedAt: row.last_used_at,
      revokedAt: row.revoked_at,
      status: getMcpTokenStatus(row)
    };
  }
  
  // ---- 读取 MCP 设置 ----
  app.get('/api/admin/mcp/config', requireAuth, async (req, res) => {
    try {
      const stored = await db.getStoredMcpConfig();
      const tokens = await db.listMcpTokens();
      const views = tokens.map(toMcpTokenView);
  
      const stats = {
        total: views.length,
        active: views.filter((t) => t.status === 'active').length,
        revoked: views.filter((t) => t.status === 'revoked').length,
        expired: views.filter((t) => t.status === 'expired').length
      };
  
      const master = resolveAdminMasterToken(stored);
  
      res.json({
        // 是否已在后台保存过配置（false 表示仍在用环境变量兜底）
        configured: stored !== null,
        enabled: stored ? stored.enabled !== false : true,
        allowedHosts: stored
          ? (Array.isArray(stored.allowedHosts) ? stored.allowedHosts : [])
          : MCP_ALLOWED_HOSTS,
        endpointPath: '/mcp',
        masterToken: {
          configured: Boolean(master.token),
          masked: maskSecret(master.token),
          // database = 后台生成；env = 环境变量兜底；none = 还没生成
          source: master.source,
          rotatedAt: stored && typeof stored.masterTokenRotatedAt === 'string'
            ? stored.masterTokenRotatedAt
            : null
        },
        scopes: [
          { value: SCOPE_READ, label: '读取动态（list_news / get_news）' },
          { value: SCOPE_WRITE, label: '写入动态（新建 / 修改 / 发布 / 撤稿）' },
          { value: SCOPE_PRODUCT_READ, label: '读取产品（列产品 / 读详情 / 读产品文档）' },
          { value: SCOPE_PRODUCT_WRITE, label: '写入产品与产品文档（新建 / 修改；产品上架仍需人工）' }
        ],
        stats
      });
    } catch (e) {
      console.error('GET /api/admin/mcp/config error:', e);
      res.status(500).json({ error: '读取 MCP 设置失败' });
    }
  });
  
  // ---- 主令牌：查看（复制） ----
  //
  // 与子令牌的关键差别：子令牌明文只在签发那一刻返回一次，库里只存 sha256；
  // 主令牌必须**随时能复制**（运维要把它交给 AI 工具，可能在任意时刻取用），
  // 所以库里存明文、这里按需回明文。
  //
  // 但「按需」是硬要求：默认只回掩码（configured + masked），
  // 明文必须由调用方显式要求（?reveal=1）才给 —— 后台页面点「显示明文」时才带这个参数。
  // 否则任何一次后台列表渲染都会把主令牌明文塞进浏览器缓存 / 代理日志。
  //
  // 因此这个端点必须是 requireAuth —— 它等价于交出 MCP 全权限。
  app.get('/api/admin/mcp/master-token', requireAuth, async (req, res) => {
    try {
      const stored = await db.getStoredMcpConfig();
      const master = resolveAdminMasterToken(stored);

      const reveal = req.query.reveal === '1' || req.query.reveal === 'true';

      const payload = {
        configured: Boolean(master.token),
        masked: maskSecret(master.token),
        // database = 后台生成；env = 环境变量兜底；none = 还没生成
        source: master.source,
        rotatedAt: stored && typeof stored.masterTokenRotatedAt === 'string'
          ? stored.masterTokenRotatedAt
          : null
      };

      // 明文直出，仅在显式要求时（供「复制」按钮使用）
      if (reveal) {
        payload.token = master.token;
      }

      res.json(payload);
    } catch (e) {
      console.error('GET /api/admin/mcp/master-token error:', e);
      res.status(500).json({ error: '读取主令牌失败' });
    }
  });
  
  // ---- 主令牌：生成 / 轮换 ----
  //
  // 轮换会**立即作废**旧令牌（鉴权每次请求都现读配置，不缓存），
  // 所以已经配到 AI 客户端里的旧令牌会当场失效，需要重新分发。
  // 因此：已存在令牌时必须显式 confirm，避免误点把唯一的副本弄丢。
  app.post('/api/admin/mcp/master-token', requireAuth, async (req, res) => {
    try {
      const body = req.body || {};
      const stored = await db.getStoredMcpConfig();
      const existing = resolveAdminMasterToken(stored);
  
      if (existing.token && body.confirm !== true) {
        return res.status(409).json({
          error: '主令牌已存在。轮换会立即作废旧令牌，请确认后重试。',
          code: 'MCP_MASTER_TOKEN_CONFIRM_REQUIRED',
          masked: maskSecret(existing.token)
        });
      }
  
      const token = generateMcpToken();
      const nextConfig = Object.assign({}, stored && typeof stored === 'object' ? stored : {}, {
        masterToken: token,
        masterTokenRotatedAt: new Date().toISOString()
      });
  
      const saved = await db.saveMcpConfig(nextConfig);
      if (!saved || saved.masterToken !== token) {
        console.error('POST /api/admin/mcp/master-token: 写入后回读不一致');
        return res.status(500).json({ error: '主令牌已写入但回读失败，请到数据库核对后重试' });
      }
  
      writeOperationLog(
        existing.token ? 'MCP_MASTER_TOKEN_ROTATE' : 'MCP_MASTER_TOKEN_CREATE',
        getAdminUsername(req),
        existing.token
          ? '[MCP] 主令牌轮换：旧令牌立即作废'
          : '[MCP] 主令牌生成'
      );
  
      res.json({
        success: true,
        token,
        masked: maskSecret(token),
        rotated: Boolean(existing.token),
        rotatedAt: nextConfig.masterTokenRotatedAt,
        message: existing.token
          ? '主令牌已轮换，旧令牌立即失效，请重新分发'
          : '主令牌已生成'
      });
    } catch (e) {
      console.error('POST /api/admin/mcp/master-token error:', e);
      res.status(500).json({ error: '生成主令牌失败' });
    }
  });
  
  // ---- 保存 MCP 设置 ----
  app.put('/api/admin/mcp/config', requireAuth, async (req, res) => {
    try {
      const { enabled, allowedHosts } = req.body || {};
  
      if (enabled !== undefined && typeof enabled !== 'boolean') {
        return res.status(400).json({ error: 'enabled 必须是布尔值' });
      }
  
      let hosts = [];
      if (allowedHosts !== undefined) {
        if (!Array.isArray(allowedHosts)) {
          return res.status(400).json({ error: 'allowedHosts 必须是数组' });
        }
        if (allowedHosts.length > MCP_ALLOWED_HOSTS_MAX) {
          return res.status(400).json({ error: `Host 白名单最多 ${MCP_ALLOWED_HOSTS_MAX} 条` });
        }
        const seen = [];
        for (const raw of allowedHosts) {
          if (typeof raw !== 'string') {
            return res.status(400).json({ error: 'Host 白名单只能包含字符串' });
          }
          const host = raw.trim();
          if (!host) continue;
          if (!isValidMcpHostname(host)) {
            return res.status(400).json({
              error: `Host 白名单包含非法条目「${host}」。只写主机名，不要带端口或协议（例如 www.booming.one）`
            });
          }
          if (!seen.includes(host)) seen.push(host);
        }
        hosts = seen;
      }
  
      const stored = await db.getStoredMcpConfig();
      const nextConfig = {
        enabled: enabled !== undefined ? enabled : stored ? stored.enabled !== false : true,
        allowedHosts: hosts
      };
  
      // 主令牌不能被这次保存顺手抹掉 —— saveMcpConfig 是覆盖写整份 JSON。
      // 主令牌由「生成 / 轮换」按钮单独管理，与启用开关、Host 白名单互不相干。
      const master = resolveAdminMasterToken(stored);
      if (master.source === 'database') {
        nextConfig.masterToken = master.token;
        if (stored && typeof stored.masterTokenRotatedAt === 'string') {
          nextConfig.masterTokenRotatedAt = stored.masterTokenRotatedAt;
        }
      }
  
      await db.saveMcpConfig(nextConfig);
      writeOperationLog('MCP_CONFIG_UPDATE', getAdminUsername(req),
        `[MCP] 配置更新：enabled=${nextConfig.enabled}, allowedHosts=${nextConfig.allowedHosts.join(',') || '(空)'}`);
  
      res.json({
        success: true,
        configured: true,
        enabled: nextConfig.enabled,
        allowedHosts: nextConfig.allowedHosts
      });
    } catch (e) {
      console.error('PUT /api/admin/mcp/config error:', e);
      res.status(500).json({ error: '保存 MCP 设置失败' });
    }
  });
  
  // ---- 令牌列表 ----
  app.get('/api/admin/mcp/tokens', requireAuth, async (req, res) => {
    try {
      const rows = await db.listMcpTokens();
      res.json({ tokens: rows.map(toMcpTokenView) });
    } catch (e) {
      console.error('GET /api/admin/mcp/tokens error:', e);
      res.status(500).json({ error: '读取令牌列表失败' });
    }
  });
  
  // ---- 申请（签发）新令牌 ----
  app.post('/api/admin/mcp/tokens', requireAuth, async (req, res) => {
    try {
      const { name, scopes, expiresInDays } = req.body || {};
  
      const tokenName = typeof name === 'string' ? name.trim() : '';
      if (!tokenName) {
        return res.status(400).json({ error: '请填写令牌用途（名称）' });
      }
      if (tokenName.length > 100) {
        return res.status(400).json({ error: '令牌名称不能超过 100 个字符' });
      }
  
      const scopeResult = normalizeMcpScopes(scopes);
      if (!scopeResult.ok) {
        return res.status(400).json({ error: scopeResult.error });
      }
  
      let days = MCP_TOKEN_DEFAULT_DAYS;
      if (expiresInDays !== undefined && expiresInDays !== null && expiresInDays !== '') {
        const parsed = Number(expiresInDays);
        if (!Number.isInteger(parsed) || parsed < 0 || parsed > MCP_TOKEN_MAX_DAYS) {
          return res.status(400).json({ error: `有效期必须是 0（永不过期）或 1-${MCP_TOKEN_MAX_DAYS} 之间的整数天` });
        }
        days = parsed;
      }
  
      const plaintext = generateMcpToken();
      const expiresAt = days > 0
        ? new Date(Date.now() + days * 24 * 60 * 60 * 1000)
        : null;
  
      const record = await db.createMcpToken({
        name: tokenName,
        tokenHash: hashMcpToken(plaintext),
        tokenPrefix: getMcpTokenPreview(plaintext),
        scopes: formatMcpScopes(scopeResult.scopes),
        createdBy: getAdminUsername(req),
        expiresAt
      });
  
      if (!record) {
        console.error('POST /api/admin/mcp/tokens: 写入后回读失败, name=', tokenName);
        return res.status(500).json({ error: '令牌已写入但回读失败，请到数据库核对后重试' });
      }
  
      writeOperationLog('MCP_TOKEN_CREATE', getAdminUsername(req),
        `[MCP] 签发令牌「${tokenName}」(${record.token_prefix}) scopes=${record.scopes} expires=${expiresAt ? expiresAt.toISOString() : 'never'}`);
  
      res.status(201).json({
        success: true,
        // 明文只在这里出现一次 —— 前端展示后请立刻复制走，刷新即不可再见
        token: plaintext,
        record: toMcpTokenView(record)
      });
    } catch (e) {
      console.error('POST /api/admin/mcp/tokens error:', e);
      res.status(500).json({ error: '签发令牌失败' });
    }
  });
  
  // ---- 吊销令牌 ----
  app.post('/api/admin/mcp/tokens/:id/revoke', requireAuth, async (req, res) => {
    try {
      const tokenId = Number(req.params.id);
      if (!Number.isInteger(tokenId) || tokenId <= 0) {
        return res.status(400).json({ error: '令牌 id 不合法' });
      }
  
      // 二次确认：与 /api/security/config 的 MODIFY_WHITELIST 同一套做法，
      // 防止被劫持的 admin 会话「一键吊销全部令牌」
      if (!req.body || req.body.confirm !== 'REVOKE_TOKEN') {
        return res.status(400).json({ error: '吊销令牌需要 confirm 字段值为 "REVOKE_TOKEN"' });
      }
  
      const rows = await db.listMcpTokens();
      const target = rows.find((row) => Number(row.id) === tokenId);
      if (!target) {
        return res.status(404).json({ error: '令牌不存在' });
      }
      if (target.revoked_at) {
        return res.status(400).json({ error: '该令牌已被吊销' });
      }
  
      const result = await db.revokeMcpToken(tokenId);
      if (!result.affectedRows) {
        return res.status(409).json({ error: '吊销失败：令牌状态已变化，请刷新后重试' });
      }
  
      writeOperationLog('MCP_TOKEN_REVOKE', getAdminUsername(req),
        `[MCP] 吊销令牌「${target.name}」(${target.token_prefix})`);
  
      res.json({ success: true });
    } catch (e) {
      console.error('POST /api/admin/mcp/tokens/:id/revoke error:', e);
      res.status(500).json({ error: '吊销令牌失败' });
    }
  });
};
