require('dotenv').config({ quiet: true });

// Process-level safety net: 防止任何未捕获异常导致 Node 进程崩溃
// 主要场景: mysql2 promise pool 在连接重置时抛 ECONNRESET，
// 若上层 await 未 try/catch 会变成 unhandledRejection，Node 默认行为是崩溃。
process.on('unhandledRejection', (reason, promise) => {
  console.error('[FATAL] Unhandled Rejection at:', promise, 'reason:', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[FATAL] Uncaught Exception:', err);
});

const express = require('express');
const session = require('express-session');
const MySQLStoreFactory = require('express-mysql-session');
const { createResilientSessionStore } = require('./lib/session-store');
const mysql = require('mysql2/promise');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const compression = require('compression');
const nodemailer = require('nodemailer');
const crypto = require('crypto');
const db = require('./db');
const appPackage = require('./package.json');
const { createMcpRouter } = require('./lib/mcp/server');
const { normalizeSupportPriority } = require('./lib/settings-policy');
const { resolveAndValidateOrderItem } = require('./lib/order-policy');
const initPolicy = require('./lib/init-policy');
const { adminHtmlGuard } = require('./lib/admin-pages');
const initService = require('./lib/init');
const envFile = require('./lib/env-file');
const envConfigService = require('./lib/env-config-service');
const cloudInit = require('./lib/cloud-init');
const {
  generateMcpToken,
  hashMcpToken,
  getMcpTokenPreview,
  normalizeMcpScopes,
  formatMcpScopes,
  SCOPE_READ,
  SCOPE_WRITE,
  SCOPE_PRODUCT_READ,
  SCOPE_PRODUCT_WRITE
} = require('./lib/mcp/tokens');

const {
  BACKUP_DIR,
  BACKUP_FILENAME_RE,
  runMysqldump,
  runMysqlImport,
  getBackupList,
  pruneToLast3
} = require('./lib/backup');
const {
  writeLoginLog,
  writeOperationLog,
  writeEmailLog,
  writeOrderLog,
  getLoginLogs,
  getLogsByType,
  getLogFiles,
  getLogFilesByType
} = require('./lib/logging');
const { verifyPayPalWebhook } = require('./lib/paypal');
const { parseDurationToDays, calculateSlidingWindowExpiry } = require('./lib/license-time');
const {
  isValidMacAddress,
  isValidEmail,
  isValidActivationCode,
  ACTIVATION_STATUS
} = require('./lib/input-validators');

const app = express();

// Session 版本控制 - 只在首次启动时创建版本号，后续启动复用旧版本
// 这样服务器重启（崩溃恢复、部署）不会让所有 session 失效
const DATA_DIR = path.join(__dirname, 'data');
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}
const SESSION_VERSION_FILE = path.join(DATA_DIR, 'session.version');
let currentSessionVersion;
try {
  currentSessionVersion = fs.readFileSync(SESSION_VERSION_FILE, 'utf8').trim();
  if (!currentSessionVersion) throw new Error('empty version');
} catch {
  currentSessionVersion = Date.now().toString(36);
  fs.writeFileSync(SESSION_VERSION_FILE, currentSessionVersion);
}

// 安全配置 - 默认值（可在后台设置）
let securityConfig = {
  maxAttempts: 100,           // 触发封禁的尝试次数
  criticalAttempts: 1000,     // 触发严重警告的尝试次数
  attemptWindow: 60 * 60 * 1000,    // 1小时窗口
  lockoutDuration: 60 * 60 * 1000,  // 封禁时长 1小时
  suspiciousDuration: 24 * 60 * 60 * 1000,  // 可疑记录保留 24小时
  // API 限流配置
  apiRateLimit: {
    enabled: true,            // 是否启用
    windowMs: 1000,           // 时间窗口（毫秒）
    maxRequests: 100,         // 窗口内最大请求数
    blockDuration: 60000,     // 超过阈值后封禁时长（毫秒）
    whitelist: []             // IP白名单
  }
};

// 防暴力破解 - 登录限制
const loginAttempts = new Map(); // { ip: { count, lastAttempt, lockedUntil, records[] } }
const blockedIPs = new Map();    // { ip: { until, reason } }

// API 限流
const apiRateLimitMap = new Map(); // { ip: { count, resetTime } }
const apiBlockedIPs = new Map();    // { ip: { until, reason } }

// 修复 M1: 内存 Map 大小上限 + 定期清理过期项,防长时间运行内存泄漏
// LRU 简化:超限时按 insertion order 删最旧的(避免引入完整 LRU 库)
const RATE_MAP_MAX = 50000;       // 5 万条上限(足够覆盖正常流量峰值)
const RATE_MAP_CLEAN_INTERVAL = 10 * 60 * 1000; // 10 分钟扫一次过期项
function pruneRateMap(map, isExpired) {
  if (map.size > RATE_MAP_MAX) {
    // 删到 80%(留 20% buffer)
    const target = Math.floor(RATE_MAP_MAX * 0.8);
    const toRemove = map.size - target;
    let removed = 0;
    for (const key of map.keys()) {
      if (removed >= toRemove) break;
      map.delete(key);
      removed++;
    }
  }
  // 顺便清过期项
  for (const [key, val] of map.entries()) {
    if (isExpired(val)) map.delete(key);
  }
}
setInterval(() => {
  pruneRateMap(loginAttempts, v => v.lockedUntil && v.lockedUntil < Date.now() - securityConfig.suspiciousDuration);
  pruneRateMap(blockedIPs, v => v.until && v.until < Date.now());
  pruneRateMap(apiRateLimitMap, v => v.resetTime && v.resetTime < Date.now() - 60000);
  pruneRateMap(apiBlockedIPs, v => v.until && v.until < Date.now());
  pruneRateMap(publicEndpointRateLimit, v => v.resetTime && v.resetTime < Date.now() - 60000);
  pruneRateMap(registerAttempts, v => v.windowStart && v.windowStart < Date.now() - REGISTER_RATE_WINDOW);
}, RATE_MAP_CLEAN_INTERVAL).unref(); // .unref() 让定时器不阻止进程退出

// 修复 I12: 每日清理 7+ 天的 data/emails/email-*.json(邮件内容存档)
//         邮件发送详情已持久化到 logs/email-*.log,这里只清内容快照避免磁盘膨胀
const EMAIL_CONTENT_DIR = path.join(__dirname, 'data', 'emails');
const EMAIL_CONTENT_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 天
const EMAIL_CLEAN_INTERVAL = 24 * 60 * 60 * 1000; // 24 小时
async function cleanupOldEmailContents() {
  if (!fs.existsSync(EMAIL_CONTENT_DIR)) return;
  const now = Date.now();
  let removed = 0;
  try {
    const files = await fs.promises.readdir(EMAIL_CONTENT_DIR);
    for (const f of files) {
      if (!f.startsWith('email-') || !f.endsWith('.json')) continue;
      const fp = path.join(EMAIL_CONTENT_DIR, f);
      const stat = await fs.promises.stat(fp);
      if (now - stat.mtimeMs > EMAIL_CONTENT_TTL_MS) {
        await fs.promises.unlink(fp).catch(() => {});
        removed++;
      }
    }
    if (removed > 0) console.log(`[cleanup] removed ${removed} stale email content files`);
  } catch (e) {
    console.error('[cleanup] email content cleanup failed:', e.message);
  }
}
// 启动 1 小时后首次跑(让 MySQL 池先稳),之后每 24 小时
setTimeout(cleanupOldEmailContents, 60 * 60 * 1000).unref();
setInterval(cleanupOldEmailContents, EMAIL_CLEAN_INTERVAL).unref();

// 获取客户端IP
// 配合 app.set('trust proxy', 'loopback') — 仅信任 127.0.0.1 传来的 X-Forwarded-For
// nginx 反代场景下 req.ip 拿真实客户端 IP;非 loopback 直连则 req.ip = socket.remoteAddress
// 这样攻击者无法通过伪造 XFF 头绕过 IP 黑名单/限流
function getClientIp(req) {
  return req.ip ||
         req.connection?.remoteAddress ||
         req.socket?.remoteAddress ||
         'unknown';
}

// API 限流检查
function checkApiRateLimit(req, res, next) {
  const config = securityConfig.apiRateLimit;
  if (!config.enabled) return next();

  const ip = getClientIp(req);

  // 检查白名单
  if (config.whitelist.includes(ip)) return next();

  // 检查是否已被限流封禁
  const blocked = apiBlockedIPs.get(ip);
  if (blocked) {
    if (blocked.until > Date.now()) {
      const remaining = Math.ceil((blocked.until - Date.now()) / 1000);
      return res.status(429).json({
        error: '请求过于频繁，请稍后再试',
        retryAfter: remaining
      });
    } else {
      apiBlockedIPs.delete(ip);
    }
  }

  const now = Date.now();
  const record = apiRateLimitMap.get(ip);

  if (!record || now > record.resetTime) {
    // 新记录或已过期，重置
    apiRateLimitMap.set(ip, {
      count: 1,
      resetTime: now + config.windowMs
    });
    return next();
  }

  record.count++;
  apiRateLimitMap.set(ip, record);

  if (record.count > config.maxRequests) {
    // 超过阈值，封禁
    apiBlockedIPs.set(ip, {
      until: Date.now() + config.blockDuration,
      reason: `API请求超过阈值(${config.maxRequests}/${config.windowMs}ms)`
    });
    return res.status(429).json({
      error: '请求过于频繁，请稍后再试',
      retryAfter: Math.ceil(config.blockDuration / 1000)
    });
  }

  next();
}

// 公共端点限流器（修复 S12/S13：/api/install 和 /api/telemetry 是无认证公开端点，
// 全局 apiRateLimit 默认 100/sec 太宽松，攻击者可灌满 installations / telemetry 表）
// 改成每个 IP 最多 30 次/分钟，超过直接 429
const publicEndpointRateLimit = new Map(); // ip -> { count, resetTime }
const PUBLIC_ENDPOINT_LIMIT = 30;
const PUBLIC_ENDPOINT_WINDOW = 60 * 1000;
function checkPublicEndpointRateLimit(req, res, next) {
  const ip = getClientIp(req);
  const now = Date.now();
  const record = publicEndpointRateLimit.get(ip);
  if (!record || now > record.resetTime) {
    publicEndpointRateLimit.set(ip, { count: 1, resetTime: now + PUBLIC_ENDPOINT_WINDOW });
    return next();
  }
  record.count++;
  if (record.count > PUBLIC_ENDPOINT_LIMIT) {
    return res.status(429).json({
      error: '该端点请求过于频繁，请稍后再试',
      retryAfter: Math.ceil((record.resetTime - now) / 1000)
    });
  }
  next();
}

// 注册限流（I4：/api/user/register 原本只受全局 apiRateLimit 约束 ——
// 100 次/秒，对「建号 + 写 registration_logs + 发验证邮件」这种写操作等于不设防）。
//
// 单独计数，不和登录共用一张表：登录失败触发的封禁是针对登录的，
// 复用同一张表会出现「你登录失败得多 → 你连注册都不让做」的连坐。
//
// 只限「成功建号」：失败的请求不建号、不发邮件，不该占额度 ——
// 否则恶意请求能把同 IP 的正常用户额度耗光（限流本身反而变成 DoS 手段）。
// 但占位在校验入口就做，避免并发的多个请求同时通过检查各建一个号。
//
// 阈值 5 个/小时：办公网 NAT 后可能有几十个同事注册，5 个/小时够用；
// 而邮件轰炸（用 +别名 变体绕过邮箱唯一性，反复给同一个收件人发验证信）
// 需要的是比 30 次/分钟紧得多的阈值。
const registerAttempts = new Map(); // ip -> { count, windowStart }
const REGISTER_RATE_LIMIT = Number(process.env.REGISTER_RATE_LIMIT || 5);
const REGISTER_RATE_WINDOW = 60 * 60 * 1000; // 1 小时

/**
 * 注册限流检查 —— 通过时**先占一个额度**。
 *
 * @returns {{allowed: boolean, retryAfter?: number}} allowed=false 时 retryAfter 是秒
 */
function checkRegisterRateLimit(ip) {
  const now = Date.now();
  let record = registerAttempts.get(ip);
  if (!record || now - record.windowStart >= REGISTER_RATE_WINDOW) {
    record = { count: 0, windowStart: now };
    registerAttempts.set(ip, record);
  }
  if (record.count >= REGISTER_RATE_LIMIT) {
    const retryAfter = Math.ceil((record.windowStart + REGISTER_RATE_WINDOW - now) / 1000);
    return { allowed: false, retryAfter };
  }
  record.count += 1; // 占位：失败时要还回去（见 releaseRegisterRateLimit）
  return { allowed: true };
}

/** 注册没走到「建号成功」那一步时，把占用的额度还回去。 */
function releaseRegisterRateLimit(ip) {
  const record = registerAttempts.get(ip);
  if (record && record.count > 0) record.count -= 1;
}

// 发送邮件函数
async function sendEmail(mailOptions) {
  const settings = await db.getSettings();
  const email = settings.smtp;

  if (!email?.host || !email?.user) {
    console.log('邮件未配置，跳过发送');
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

    await transporter.sendMail(mailOptions);
    writeEmailLog('SENT', mailOptions.to, mailOptions.subject);
    return true;
  } catch (error) {
    console.error('邮件发送失败:', error);
    writeEmailLog('FAILED', mailOptions.to, mailOptions.subject, error.message);
    return false;
  }
}

// 生成激活码（格式：xxxxx-xxxxx-xxxxx-xxxxx-xxxxx，每段5位，使用 crypto 安全随机）
function generateActivationCodes(count = 5) {
  const codes = [];
  const usedCodes = new Set();

  while (codes.length < count) {
    // 13 bytes = 26 hex chars, 切5段每段5字符
    const bytes = crypto.randomBytes(13).toString('hex').toUpperCase();
    const code = `${bytes.slice(0,5)}-${bytes.slice(5,10)}-${bytes.slice(10,15)}-${bytes.slice(15,20)}-${bytes.slice(20,25)}`;

    // 检查是否重复
    if (!usedCodes.has(code)) {
      usedCodes.add(code);
      codes.push(code);
    }
  }

  return codes;
}

// 检查IP是否被封禁
function isIPBlocked(ip) {
  const blocked = blockedIPs.get(ip);
  if (blocked && blocked.until > Date.now()) {
    return { blocked: true, remainingSeconds: Math.ceil((blocked.until - Date.now()) / 1000), reason: blocked.reason };
  }
  // 清理过期记录
  if (blocked && blocked.until <= Date.now()) {
    blockedIPs.delete(ip);
  }
  return { blocked: false };
}

// 封禁IP
function blockIP(ip, duration, reason) {
  blockedIPs.set(ip, {
    until: Date.now() + duration,
    reason: reason,
    blockedAt: new Date().toISOString()
  });
  loginAttempts.delete(ip); // 清除该IP的尝试记录
}

// 检查登录速率限制
function checkLoginRateLimit(ip) {
  // 首先检查是否已被封禁
  const blockStatus = isIPBlocked(ip);
  if (blockStatus.blocked) {
    return { allowed: false, blocked: true, remainingSeconds: blockStatus.remainingSeconds, reason: blockStatus.reason };
  }

  const now = Date.now();
  const record = loginAttempts.get(ip);

  if (!record) {
    loginAttempts.set(ip, { count: 1, lastAttempt: now, records: [{ time: now, result: 'attempt' }] });
    return { allowed: true, remaining: securityConfig.maxAttempts - 1 };
  }

  // 如果超过窗口时间，重置计数
  if (now - record.lastAttempt > securityConfig.attemptWindow) {
    loginAttempts.set(ip, { count: 1, lastAttempt: now, records: [{ time: now, result: 'attempt' }] });
    return { allowed: true, remaining: securityConfig.maxAttempts - 1 };
  }

  // 在窗口时间内，增加计数
  record.count++;
  record.lastAttempt = now;
  record.records.push({ time: now, result: 'attempt' });

  // 检查是否达到严重警告级别
  if (record.count > securityConfig.criticalAttempts) {
    writeLoginLog('critical', ip, null, 'CRITICAL_THRESHOLD', `Attempts: ${record.count}`);
    return { allowed: false, critical: true, reason: '检测到异常登录行为，您的IP已被记录并提交安全审计' };
  }

  // 检查是否超过封禁阈值
  if (record.count > securityConfig.maxAttempts) {
    blockIP(ip, securityConfig.lockoutDuration, '登录尝试次数过多');
    writeLoginLog('alert', ip, null, 'IP_BLOCKED', `Attempts: ${record.count}, Duration: ${securityConfig.lockoutDuration / 1000}s`);
    return { allowed: false, blocked: true, remainingSeconds: securityConfig.lockoutDuration / 1000, reason: '登录尝试次数过多，已被临时封禁' };
  }

  loginAttempts.set(ip, record);
  return { allowed: true, remaining: securityConfig.maxAttempts - record.count };
}

// 清除登录尝试记录
function clearLoginAttempts(ip) {
  loginAttempts.delete(ip);
}

// Session配置
const sessionDbConfig = db.getDbConfig().mysql;
const MySQLStore = MySQLStoreFactory(session);
// express-mysql-session@3.0.3 的 prepareOptionsForMySQL2 有白名单,不传递
// enableKeepAlive / keepAliveInitialDelay。手动建 pool（带 keepAlive）再传
// 进去作为第二个 connection 参数，避开白名单。修复后无 ECONNRESET。
const sessionPool = mysql.createPool({
  host: sessionDbConfig.host,
  port: sessionDbConfig.port,
  user: sessionDbConfig.user,
  password: sessionDbConfig.password,
  database: sessionDbConfig.database,
  waitForConnections: true,
  connectionLimit: 5,
  queueLimit: 0,
  enableKeepAlive: true,
  keepAliveInitialDelay: 10000
});
const sessionStore = new MySQLStore({
  createDatabaseTable: true,
  schema: {
    tableName: 'sessions',
    columnNames: { session_id: 'session_id', expires: 'expires', data: 'data' }
  },
  clearExpired: true,
  checkExpirationInterval: 15 * 60 * 1000,
  expiration: 30 * 24 * 60 * 60 * 1000
}, sessionPool);

// 会话存储包一层错误兜底（见 lib/session-store.js）：
// sessionPool 在进程启动时就绑定了当时那套库参数 —— /init 向导写完新的 .env
// 后不重启进程，存储就会指向旧库。此时浏览器带着 cookie 的每个请求
// 都会让读会话失败，原本会一路冒泡成 500（整站连 favicon 都挂）。
// 降级后表现为「会话读不到 = 未登录」，受保护页面跳登录，页面本身正常返回。
const resilientSessionStore = createResilientSessionStore(sessionStore);

// 安全启动检查：强制生产使用非占位密钥
const PLACEHOLDER_SECRETS = new Set([
  'booming-tech-secret-key-change-in-production',
  'default-secret-change-in-production',
  'change-me-in-production-2026'
]);

// .env 现在是**Init 向导的产物**（仓库里只留 .env.example）。
// 于是「密钥没配好」有两种截然不同的含义，必须分开处理：
//
//   A. 缺失 —— 全新部署还没跑过向导，或部署坏了但还没修。
//      缺失 ≠ 危险：临时密钥每次重启都变，猜不到。
//      **绝不能 exit(1)**：进程一退出，向导也跟着没了，初始化界面就失去了意义
//      （和「数据库连不上就退出」是同一类错误）。用进程内临时随机密钥顶住，
//      等向导把正式密钥写进 .env。
//
//   B. 命中已知占位值（如 change-me-in-production）——
//      占位值是公开的，任何人都能伪造会话 Cookie。必须 fail-closed 拒绝启动。
//
// 分界是「有没有值」而不是「.env 在不在」：docker 部署常常用环境变量注入密钥、
// 不落 .env，那属于「配好了」，不该被拦。
const envFilePresent = envFile.envFileExists();
const rawSessionSecret = process.env.SESSION_SECRET || '';
const rawCronToken = process.env.CRON_TOKEN || '';

if (PLACEHOLDER_SECRETS.has(rawSessionSecret)) {
  console.error('FATAL: SESSION_SECRET is a known placeholder value. Refusing to start.');
  process.exit(1);
}
if (PLACEHOLDER_SECRETS.has(rawCronToken)) {
  console.error('FATAL: CRON_TOKEN is a known placeholder value. Refusing to start.');
  process.exit(1);
}

if (!rawSessionSecret) {
  // 临时密钥只在内存里，不落盘 —— 正式密钥由 Init 向导生成后写进 .env
  process.env.SESSION_SECRET = envFile.generateSecret();
  console.warn('  ⚠ 未配置 SESSION_SECRET —— 使用本次启动的临时密钥（重启后失效）。');
  console.warn('    请在 /init 或后台「系统设置 → 数据库」保存配置，正式密钥会写进 .env。');
}
if (!rawCronToken) {
  process.env.CRON_TOKEN = envFile.generateHexToken();
  console.warn('  ⚠ 未配置 CRON_TOKEN —— 使用本次启动的临时令牌（重启后失效）。');
}
if (!envFilePresent) {
  console.warn('  ⚠ 未找到 .env —— 站点尚未完成初始化，请访问 /init 继续。');
}
// MCP_TOKEN 不再是「启动前置条件」—— 主令牌改由后台「系统设置 → MCP」生成/轮换。
//
// 为什么从 fail-closed(进程) 改成 fail-closed(端点)：
//   旧模型下 MCP_TOKEN 缺失 = 进程拒绝启动。若沿用，管理员在后台申请令牌之前
//   就必须先手工编辑 .env —— 那等于「令牌申请」这个功能永远用不上。
//   现在：进程照常启动；端点若拿不到任何可用凭据（既无主令牌，也没有后台签发的
//   有效令牌），/mcp 一律返回 503 —— 被保护的是「端点不被无凭据访问」，而不是「进程」。
//
// 环境变量 MCP_TOKEN 仍然作为兼容回退保留（存量部署），但优先级低于后台生成的主令牌。
if (!process.env.MCP_TOKEN) {
  console.warn('[WARN] 未配置 MCP_TOKEN —— /mcp 主令牌请在后台「系统设置 → MCP」生成；');
  console.warn('       若后台也没有签发任何有效令牌，端点会返回 503（fail-closed）。');
} else if (PLACEHOLDER_SECRETS.has(process.env.MCP_TOKEN)) {
  console.warn('[WARN] MCP_TOKEN 是已知占位值，已按「未配置」处理。');
  process.env.MCP_TOKEN = '';
}

app.use(session({
  store: resilientSessionStore,
  secret: process.env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  rolling: true,
  cookie: {
    maxAge: 30 * 24 * 60 * 60 * 1000,
    httpOnly: true,
    sameSite: 'strict',
    // 生产环境（HTTPS）下 secure=true，cookie 只通过 HTTPS 传输
    secure: process.env.NODE_ENV === 'production'
  }
}));

// Session 版本检查 - 服务器重启后使旧 session 失效
app.use((req, res, next) => {
  // 仅当session存在且有sessionVersion时检查版本
  // 新创建的session没有sessionVersion，不需要清除
  if (req.session && req.session.sessionVersion !== undefined && req.session.sessionVersion !== currentSessionVersion) {
    req.session.destroy();
  }
  next();
});

// Security headers (defense in depth — 即使 XSS 注入,浏览器也阻止执行)
app.use((req, res, next) => {
  // frame-ancestors 'none' — 防 clickjacking (X-Frame-Options 已被现代浏览器弃用)
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; " +
    "img-src 'self' data: https:; " +
    "script-src 'self' 'unsafe-inline'; " +  // 'unsafe-inline' 暂留(admin 页 + 部分公开页还有 inline script),后续重构
    "style-src 'self' 'unsafe-inline'; " +   // admin 主题需要 inline style
    "connect-src 'self'; " +
    "font-src 'self' data:; " +
    "object-src 'none'; " +                  // 禁 Flash / 旧插件
    "base-uri 'self'; " +                    // 防止 <base> 标签劫持相对 URL
    "frame-ancestors 'none'; " +             // 防 clickjacking
    "form-action 'self'; " +                 // 防止 form 提交到外站
    "upgrade-insecure-requests"              // 自动升级 http:// → https://
  );
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  next();
});

// CSRF 防御 - 检查 state-changing 请求的 Origin 头
const STATE_CHANGING_METHODS = ['POST', 'PUT', 'DELETE', 'PATCH'];
app.use((req, res, next) => {
  if (!STATE_CHANGING_METHODS.includes(req.method)) return next();
  const origin = req.headers.origin;
  const host = req.headers.host;
  // 允许同源（无 Origin 或匹配 host）
  if (!origin) return next();
  if (origin === `http://${host}` || origin === `https://${host}`) return next();
  // 允许 Origin: null（某些旧客户端 / 文件下载场景）
  if (origin === 'null') return next();
  console.warn(`[CSRF] Blocked ${req.method} ${req.path} from origin ${origin} (expected host ${host})`);
  return res.status(403).json({ error: '跨源请求被拒绝' });
});

// 中间件
app.use(cors({
  origin: true,
  credentials: true
}));
app.use(compression());
// ===== MCP (Model Context Protocol) =====
// AI 工具通过 Streamable HTTP 走 /mcp 发布「动态」(news 表) 与「产品 / 产品文档」
// (products / product_docs 表)。
//
// 重要：产品的**上架**不开放给 MCP —— AI 建出来的产品一律是草稿（products.status=0），
// 上架必须人工在后台点。原因与做法详见 docs/mcp-endpoint.md §3.4。
//
// 挂载点必须在全局 express.json() 之前：MCP 单次请求会带整篇文章正文，
// 全局 100kb 上限装不下；MCP 路由自带 2mb 的 body parser（body-parser 会给
// 已解析的请求打 req._body 标记，全局解析器随后自动跳过，两者不冲突）。
const MCP_ALLOWED_HOSTS = (process.env.MCP_ALLOWED_HOSTS || '')
  .split(',')
  .map((host) => host.trim())
  .filter(Boolean);

/**
 * 解析当前生效的 MCP 配置。
 *
 * 后台保存过就以后台为准（enabled / allowedHosts / masterToken 都能在后台改，
 * 改完立即生效）；从未保存过则回退到环境变量默认值 —— 这样从旧版本升级上来时行为完全不变。
 *
 * 主令牌存在数据库里（后台点击生成/轮换），因此每次请求都会重新读 ——
 * 后台轮换主令牌后立即生效，不需要重启进程。
 *
 * 注意：这个函数每次 MCP 请求都会调一次（一次 settings 主键查询）。
 * MCP 请求量很低（AI 工具调用），不值得为它引入缓存与失效逻辑；
 * 换来的是「后台改设置立刻生效」，没有陈旧窗口。
 */
async function resolveMcpConfig() {
  const stored = await db.getStoredMcpConfig();
  if (!stored) {
    return { enabled: true, allowedHosts: MCP_ALLOWED_HOSTS, masterToken: '' };
  }
  return {
    enabled: stored.enabled !== false,
    allowedHosts: Array.isArray(stored.allowedHosts) ? stored.allowedHosts : [],
    masterToken: typeof stored.masterToken === 'string' ? stored.masterToken : ''
  };
}

// /mcp 挂载在全局 Init 闸门之前（闸门在静态资源之后），所以这里单独加一道：
// 站点没装好时 MCP 端点不参与服务。
app.use('/mcp', async (req, res, next) => {
  try {
    const state = await initService.getInitState(db);
    if (!state.installed && !state.undetermined) {
      return res.status(503).json({ error: '系统尚未完成初始化' });
    }
  } catch (error) {
    // 状态查不到就放行，交给 MCP 路由自己的错误处理
    console.error('[init] MCP 安装状态检查失败:', error.message);
  }
  next();
}, createMcpRouter({
  db,
  writeOperationLog,
  logger: console,
  mcpToken: process.env.MCP_TOKEN || '',
  allowedHosts: MCP_ALLOWED_HOSTS,
  getMcpConfig: resolveMcpConfig,
  serverVersion: appPackage.version || '1.0.0'
}));
// Global JSON limit: 100KB (safe for normal API calls; file uploads use multer directly)
app.use(express.json({
  limit: '100kb',
  // 捕获原始 body 给需要验签的端点用（如 PayPal webhook）
  verify: (req, res, buf) => { req.rawBody = buf; }
}));
app.use(express.urlencoded({ extended: true, limit: '100kb' }));

// 未初始化时，public/ 目录里的「页面」也要引导到 /init。
//
// 为什么需要这一段：express.static 排在全局未初始化闸门**之前**，
// 它会直接把 index.html 发出去 —— 用户看到一个所有接口都 503 的空壳首页，
// 以为站点坏了，而不是被引导去完成初始化。
// （存量站点升级时忘了补 .env 的 INITIALIZED=True，就会落进这个状态。）
//
// 只拦「页面」（根路径或以 .html 结尾），静态资源一律放行 ——
// /init 页面自己也要用 css/js/图片，把它们拦掉，向导就变成一张白纸。
//
// 放行口径与全局闸门保持一致：已初始化 / 判不出来（DB 异常）→ 放行，
// 「数据库当前不可用」或「确定未初始化」→ 引导到 /init。
app.use(async (req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  if (req.path !== '/' && !/\.html?$/i.test(req.path)) return next();
  try {
    const state = await initService.getInitState(db);
    if (state.dbUnreachable) return res.redirect('/init');
    if (state.installed || state.undetermined) return next();
    return res.redirect('/init');
  } catch (error) {
    // 判定失败时不拦 —— 页面照样给出去，让用户看到真实的错误而不是被弹去 /init
    console.error('[init] 页面闸门判定失败，放行:', error.message);
    return next();
  }
});

// 后台 HTML 闸门：public/ 下的 admin-*.html 会被 express.static 直接吐出去，
// 匿名用户因此能拿到后台页面结构，也能绕过 /admin/<子项> 规范地址。
// 这里在静态中间件之前统一收口（映射表见 lib/admin-pages.js）。
app.use(adminHtmlGuard);

// 静态资源：dev / 直连时按扩展名分发缓存头
// HTML → no-cache（每次 revalidate，确保改了能拿到）
// JS/CSS/图片/字体 → 7d immutable（生产 Nginx 接管后这一层只兜底 dev）
// 生产环境建议让 Nginx 直接 alias 直出，避开 Node，省一次进程切换
app.use(express.static(path.join(__dirname, 'public'), {
  maxAge: 0,
  immutable: false,
  etag: true,
  setHeaders: (res, filePath) => {
    if (/\.html?$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    } else {
      // 带版本戳 ?v=YYYYMMDD 的资源可永久缓存
      res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
    }
  }
}));

// res.sendFile 路径 hook：让所有通过路由 sendFile 返回的 HTML 也带 no-cache 头
// （app.get('/xxx', (req, res) => res.sendFile(...)) 这类）
app.use((req, res, next) => {
  const origSendFile = res.sendFile.bind(res);
  res.sendFile = function(p, opts, cb) {
    if (typeof p === 'string' && /\.html?$/i.test(p)) {
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    }
    return origSendFile(p, opts, cb);
  };
  next();
});

// API 限流中间件
app.use('/api/', checkApiRateLimit);

// ============================================================================
// Init 向导
//
// 「站点初始化完没有」是**双保险**判定，两个条件必须同时成立：
//   ① .env 里有 INITIALIZED=True（向导最后一步写进去的标志）
//   ② users 表里确实有 is_admin=1 的账号
// 单看①不行（.env 会被复制、被手工改），单看②也不行（建表、灌默认数据
// 都是幂等的，「表建好了但管理员还没创建」的窗口期内闸门会重新打开，
// 被人抢先建管理员接管站点）。
//
// 两道闸：
//   1. 「确实未初始化」判定 —— DB 异常时 fail-closed，拒绝写操作。
//   2. 管理员创建成功且 INITIALIZED=True 写入 .env 之后，
//      所有 Init 接口永久关闭。
//
// 关于令牌：Init 令牌机制已整体移除（data/init-token.txt / INIT_TOKEN /
// SETUP_TOKEN / /api/init/verify-token 都不再存在）。初始化期间没有令牌层，
// 唯一的边界是上面第 2 条 —— 站点一旦初始化完成，Init 接口即永久关闭。
// ============================================================================

// Init 向导与健康检查路由
// 注意：注册调用必须放在 uploadLogo / multerErrorResponder 声明之后
// （const 有暂时性死区，提前引用会直接 ReferenceError 崩溃）。

// ============================================================================
// 上传安全原语（B-4）
//
// 上传的落盘目录都在 public/ 之下，由 express.static 直出同源。
// 因此「谁能写进 public/」等价于「谁能往本站点注入脚本」——
// 传一个 logo.html 或 image.svg 就等于拿到同源 XSS。
//
// 三条铁律：
//   1. 扩展名用「锚定白名单」判定，不用子串正则（.jpg.exe / a.jpG 都要挡住）
//   2. 白名单里永远不要有 svg / html / js / php —— SVG 能内嵌 <script>
//   3. 落盘文件名只允许服务端生成的基名 + 白名单后缀，绝不复用 originalname
// ============================================================================

/** 扩展名归一：取最后一段、小写、只保留 a-z0-9。返回 '' 表示不可用。 */
function normalizeUploadExt(originalname) {
  const raw = path.extname(String(originalname || '')).toLowerCase();
  return /^\.[a-z0-9]+$/.test(raw) ? raw : '';
}

/**
 * 判断文件是否同时满足「扩展名在白名单」且「mimetype 属于该扩展名对应的类型」。
 * 只看其一都不够：扩展名可伪造，mimetype 也由客户端声明，
 * 但两者交叉校验能把「.svg 配 image/png」这类明显不一致挡掉。
 */
function isUploadAllowed(originalname, mimetype, rules) {
  const ext = normalizeUploadExt(originalname);
  if (!ext || !Object.prototype.hasOwnProperty.call(rules, ext)) return false;
  const mime = String(mimetype || '').toLowerCase();
  return rules[ext].includes(mime);
}

/** 图片类上传的白名单规则（不含 SVG —— SVG 是 XSS 载体）。 */
const IMAGE_UPLOAD_RULES = Object.freeze({
  '.jpg': ['image/jpeg', 'image/pjpeg'],
  '.jpeg': ['image/jpeg', 'image/pjpeg'],
  '.png': ['image/png', 'image/x-png'],
  '.gif': ['image/gif'],
  '.webp': ['image/webp']
});

/** 软件安装包白名单规则。 */
const SOFTWARE_UPLOAD_RULES = Object.freeze({
  '.exe': ['application/x-msdownload', 'application/octet-stream', 'application/vnd.microsoft.portable-executable', 'application/x-msdos-program'],
  '.msi': ['application/x-msi', 'application/x-msdownload', 'application/octet-stream', 'application/vnd.ms-package'],
  '.zip': ['application/zip', 'application/x-zip-compressed', 'application/octet-stream'],
  '.rar': ['application/vnd.rar', 'application/x-rar-compressed', 'application/octet-stream'],
  '.7z': ['application/x-7z-compressed', 'application/octet-stream'],
  '.tar': ['application/x-tar', 'application/octet-stream'],
  '.gz': ['application/gzip', 'application/x-gzip', 'application/octet-stream'],
  '.dmg': ['application/x-apple-diskimage', 'application/octet-stream'],
  '.pkg': ['application/x-newton-compatible-pkg', 'application/octet-stream'],
  '.deb': ['application/vnd.debian.binary-package', 'application/x-debian-package', 'application/octet-stream'],
  '.rpm': ['application/x-rpm', 'application/octet-stream'],
  '.appimage': ['application/x-executable', 'application/octet-stream'],
  '.apk': ['application/vnd.android.package-archive', 'application/octet-stream'],
  '.jar': ['application/java-archive', 'application/octet-stream'],
  '.war': ['application/java-archive', 'application/octet-stream'],
  '.pdf': ['application/pdf', 'application/octet-stream'],
  '.txt': ['text/plain', 'application/octet-stream'],
  '.doc': ['application/msword', 'application/octet-stream'],
  '.docx': ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/zip', 'application/octet-stream'],
  '.xls': ['application/vnd.ms-excel', 'application/octet-stream'],
  '.xlsx': ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/zip', 'application/octet-stream']
});

/**
 * 允许删除的软件包扩展名 —— 直接由上传白名单推导。
 *
 * 上传白名单是权威：能传上去的文件必须删得掉。
 * 之前这里手写了一份更短的列表（只有 9 种），于是 .rar / .7z / .rpm /
 * .appimage / .jar / .war / .pdf / .txt / .doc / .docx / .xls / .xlsx
 * 这些类型传得上却删不掉 —— 传错的文件只能留在磁盘上，运营只能 SSH 上去手删。
 */
const SOFTWARE_DELETABLE_EXTENSIONS = Object.freeze(Object.keys(SOFTWARE_UPLOAD_RULES));

/** 允许删除的图片扩展名 —— 同样由上传白名单推导，避免两份列表各改各的。 */
const IMAGE_DELETABLE_EXTENSIONS = Object.freeze(Object.keys(IMAGE_UPLOAD_RULES));

/** 生成一个 fileFilter，失败时返回可读的 400 文案。 */
function buildUploadFilter(rules, rejectMessage) {
  return (req, file, cb) => {
    if (isUploadAllowed(file.originalname, file.mimetype, rules)) {
      return cb(null, true);
    }
    const err = new Error(rejectMessage);
    err.isUploadRejection = true;
    cb(err);
  };
}

/**
 * 统一的 multer 错误映射：把 fileFilter 拒绝 / 超限 / 字段缺失
 * 翻译成 400 / 413，而不是让 Express 兜底成 500。
 */
function multerErrorResponder(limitLabel) {
  return (err, req, res, next) => {
    if (!err) return next();
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ error: `文件过大，上限 ${limitLabel}` });
      }
      if (err.code === 'LIMIT_UNEXPECTED_FILE') {
        return res.status(400).json({ error: '非预期的上传字段' });
      }
      return res.status(400).json({ error: err.message });
    }
    if (err && err.isUploadRejection) {
      return res.status(400).json({ error: err.message });
    }
    console.error('[upload] 未预期的错误:', err);
    return res.status(500).json({ error: '上传失败' });
  };
}

// 文件上传配置 - Logo专用
const logoStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, path.join(__dirname, 'public', 'uploads'));
  },
  filename: (req, file, cb) => {
    // 后缀只从白名单取，绝不复用 originalname 的扩展名
    const ext = normalizeUploadExt(file.originalname);
    const safeExt = Object.prototype.hasOwnProperty.call(IMAGE_UPLOAD_RULES, ext) ? ext : '.png';
    cb(null, 'logo' + safeExt);
  }
});

// Banner上传配置
const bannerStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, path.join(__dirname, 'public', 'uploads'));
  },
  filename: (req, file, cb) => {
    const ext = normalizeUploadExt(file.originalname);
    const safeExt = Object.prototype.hasOwnProperty.call(IMAGE_UPLOAD_RULES, ext) ? ext : '.png';
    cb(null, 'banner-' + Date.now() + safeExt);
  }
});

// 产品描述图片上传配置
const productImageStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, path.join(__dirname, 'public', 'uploads', 'products'));
  },
  filename: (req, file, cb) => {
    const ext = normalizeUploadExt(file.originalname);
    const safeExt = Object.prototype.hasOwnProperty.call(IMAGE_UPLOAD_RULES, ext) ? ext : '.png';
    cb(null, 'product-img-' + Date.now() + safeExt);
  }
});

// 确保产品图片目录存在
const productImageDir = path.join(__dirname, 'public', 'uploads', 'products');
if (!fs.existsSync(productImageDir)) {
  fs.mkdirSync(productImageDir, { recursive: true });
}

const uploadLogo = multer({
  storage: logoStorage,
  limits: { fileSize: 2 * 1024 * 1024, files: 1 }, // 修复 B-4：logo 原先无任何上限
  fileFilter: buildUploadFilter(IMAGE_UPLOAD_RULES, '只允许上传图片文件 (jpg, jpeg, png, gif, webp)')
});

const uploadBanner = multer({
  storage: bannerStorage,
  limits: { fileSize: 5 * 1024 * 1024, files: 1 }, // 修复 B-4：banner 原先无任何上限
  fileFilter: buildUploadFilter(IMAGE_UPLOAD_RULES, '只允许上传图片文件 (jpg, jpeg, png, gif, webp)')
});

const uploadProductImage = multer({
  storage: productImageStorage,
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: buildUploadFilter(IMAGE_UPLOAD_RULES, '只允许上传图片文件 (jpg, jpeg, png, gif, webp)')
});

// Doc 图片上传配置 - public/uploads/doc-images/<yyyy>/<mm>/
const docImageStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const now = new Date();
    const yyyy = now.getFullYear();
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const dir = path.join(__dirname, 'public', 'uploads', 'doc-images', String(yyyy), mm);
    fs.mkdir(dir, { recursive: true }, (err) => cb(err, dir));
  },
  filename: (req, file, cb) => {
    // 修复 B-4：移除 .svg —— SVG 可内嵌 <script>，直出即同源 XSS。
    // 白名单外的扩展名一律降级为 .bin，绝不原样落盘。
    const ext = normalizeUploadExt(file.originalname);
    const safeExt = Object.prototype.hasOwnProperty.call(IMAGE_UPLOAD_RULES, ext) ? ext : '.bin';
    const uuid = crypto.randomBytes(8).toString('hex');
    cb(null, `${uuid}${safeExt}`);
  }
});

const docImageUpload = multer({
  storage: docImageStorage,
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: buildUploadFilter(IMAGE_UPLOAD_RULES, '不支持的图片类型（不允许 SVG）')
});

// 数据库备份上传配置
const backupUpload = multer({
  dest: BACKUP_DIR,
  limits: { fileSize: 100 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    if (normalizeUploadExt(file.originalname) !== '.sql') {
      return cb(new Error('Only .sql files allowed'));
    }
    cb(null, true);
  }
});

// 软件文件上传配置
const softwareStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, path.join(__dirname, 'public', 'uploads', 'software'));
  },
  filename: (req, file, cb) => {
    // 修复 B-4：不再复用原始扩展名，只认白名单
    const ext = normalizeUploadExt(file.originalname);
    const safeExt = Object.prototype.hasOwnProperty.call(SOFTWARE_UPLOAD_RULES, ext) ? ext : '.bin';
    cb(null, 'software-' + Date.now() + safeExt);
  }
});

// 确保软件目录存在
const softwareDir = path.join(__dirname, 'public', 'uploads', 'software');
if (!fs.existsSync(softwareDir)) {
  fs.mkdirSync(softwareDir, { recursive: true });
}

const uploadSoftware = multer({
  storage: softwareStorage,
  limits: { fileSize: 500 * 1024 * 1024, files: 1 },
  fileFilter: buildUploadFilter(SOFTWARE_UPLOAD_RULES, '不支持的文件格式')
});

// 登录状态检查中间件
function requireAuth(req, res, next) {
  if (req.session && req.session.isAdmin) {
    return next();
  }
  if (req.path.startsWith('/api/')) {
    res.status(401).json({ error: '请先登录' });
  } else {
    res.redirect('/login');
  }
}

// 用户登录状态检查中间件
function requireUserAuth(req, res, next) {
  if (req.session && req.session.userId) {
    return next();
  }
  if (req.path.startsWith('/api/')) {
    res.status(401).json({ error: '请先登录' });
  } else {
    res.redirect('/login');
  }
}

// HTML转义函数，防止XSS
function escapeHtml(text) {
  if (text == null) return '';
  const str = String(text);
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

// ============ API路由 - 认证 ============

// Init 向导与健康检查路由（依赖 uploadLogo / multerErrorResponder，故在 multer 配置之后注册）
require('./routes/init')(app, {
  db, initPolicy, initService, envFile, envConfigService, uploadLogo, multerErrorResponder
});

// 统一登录入口（管理员 + 普通用户）
// 用户认证与账号路由（登录 / 注册 / 邮箱验证 / 个人资料）
require('./routes/auth')(app, {
  db, requireUserAuth, getClientIp, checkLoginRateLimit, writeLoginLog,
  clearLoginAttempts, loginAttempts, currentSessionVersion, sendEmail,
  isValidEmail, checkRegisterRateLimit, releaseRegisterRateLimit,
  escapeHtml, writeEmailLog
});

// 日志与遥测路由
require('./routes/logs-telemetry')(app, { db, requireAuth, checkPublicEndpointRateLimit, getClientIp });

// ============ API路由 - 订单 ============

/**
 * 下单项的校验 + 价格重算（B-1 修复）已经抽到 lib/order-policy.js。
 *
 * 抽出去的原因：验证脚本要测同一份实现，不能再各写一份内联副本
 * （B-2 那轮踩过「内联副本和被测代码静默漂移」的坑）。
 *
 * 错误码（每条都映射一个稳定字符串，方便后续日志聚合与前台文案映射）：
 *   INVALID_ITEM / INVALID_PRODUCT_ID / INVALID_QUANTITY /
 *   INVALID_TIER_INDEX / PRODUCT_NOT_FOUND / PRODUCT_NOT_AVAILABLE /
 *   TIER_NOT_AVAILABLE / TIER_OUT_OF_RANGE / PRICE_NOT_AVAILABLE
 */

// 创建订单
// 订单、支付、PayPal Webhook、Cron 与订单邮件模板
require('./routes/orders')(app, {
  db, requireAuth, requireUserAuth, sendEmail, generateActivationCodes,
  resolveAndValidateOrderItem, writeOperationLog, writeOrderLog,
  verifyPayPalWebhook, writeEmailLog
});

// 软件激活与安装记录路由
require('./routes/activate-installs')(app, {
  db, requireAuth, getClientIp, checkPublicEndpointRateLimit, writeOperationLog,
  parseDurationToDays, calculateSlidingWindowExpiry,
  isValidMacAddress, isValidEmail, isValidActivationCode, ACTIVATION_STATUS
});

// 产品、产品文档与动态（公开 + 后台管理）路由
require('./routes/products')(app, {
  db, requireAuth, checkPublicEndpointRateLimit, writeOperationLog,
  uploadProductImage, docImageUpload, multerErrorResponder
});

// 内容管理路由（分类 / 标签 / 横条 —— 桌面端内容管理工具的接口底座）
require('./routes/content-admin')(app, { db, requireAuth, writeOperationLog });

// 订阅、发信与文件上传路由
require('./routes/uploads')(app, {
  requireAuth, db, uploadSoftware, multerErrorResponder,
  SOFTWARE_DELETABLE_EXTENSIONS, IMAGE_DELETABLE_EXTENSIONS
});

// 站点设置路由
require('./routes/settings')(app, { requireAuth, db });

// MCP 管理路由（后台「系统设置 → MCP」）
require('./routes/mcp-admin')(app, {
  db,
  requireAuth,
  writeOperationLog,
  MCP_ALLOWED_HOSTS,
  SCOPE_READ,
  SCOPE_WRITE,
  SCOPE_PRODUCT_READ,
  SCOPE_PRODUCT_WRITE,
  generateMcpToken,
  hashMcpToken,
  getMcpTokenPreview,
  normalizeMcpScopes,
  formatMcpScopes
});

// 后台运维路由（主题设置、备份、CardDAV、横幅、Logo 上传）
require('./routes/admin-ops')(app, {
  requireAuth, db, writeOperationLog, uploadLogo, uploadBanner, backupUpload,
  BACKUP_DIR, BACKUP_FILENAME_RE, runMysqldump, runMysqlImport, getBackupList, pruneToLast3,
  multerErrorResponder
});

// 安全配置与安全日志路由
require('./routes/security')(app, {
  getClientIp, requireAuth, blockedIPs, apiBlockedIPs, securityConfig,
  writeLoginLog, writeOperationLog, getLoginLogs, getLogsByType, getLogFiles, getLogFilesByType
});

// 邮件配置与测试路由
require('./routes/email')(app, {
  db, requireAuth, getClientIp, writeLoginLog, writeOperationLog, writeEmailLog
});

// AI 测试与内容生成路由
require('./routes/ai')(app, { requireAuth, db, envFile, envConfigService });

// 数据库管理路由（配置 / 测试 / 复制 / 导入导出 / 切换）
require('./routes/db-admin')(app, { db, requireAuth, envFile, envConfigService, sessionStore });

// ============ API路由 - FAQ ============

// 获取所有FAQ（公开）
// FAQ 路由
require('./routes/faq')(app, { db, requireAuth });

// ============ 页面路由 ============

// 路由组按业务域拆分（拆分巨型单体）；注册顺序与原 server.js 完全一致。
require('./routes/pages')(app, { publicDir: path.join(__dirname, 'public'), requireAuth });
require('./routes/support')(app, {
  db,
  requireAuth,
  sendEmail,
  escapeHtml,
  normalizeSupportPriority
});

// Express 错误处理中间件 - 兜底所有同步错误和 next(err) 调用
// 注意：必须放在所有路由之后，且有 4 个参数（Express 靠参数数量识别 error handler）
app.use((err, req, res, next) => {
  console.error('[Express Error]', req.method, req.url, '-', err.message);
  if (res.headersSent) return next(err);

  // 保留错误自带的 4xx 状态码。
  // 以前一律回 500：静态文件缺失（sendFile 的 ENOENT）本来是 404，
  // 却被报成 500 —— 排查时会被带偏，以为是服务端炸了。
  const status = err.status || err.statusCode;
  if (Number.isInteger(status) && status >= 400 && status < 500) {
    if (err.code === 'ENOENT') {
      return res.status(404).json({ error: '资源不存在' });
    }
    return res.status(status).json({ error: err.message || '请求无法处理' });
  }

  res.status(500).json({ error: '服务器内部错误' });
});

// 启动服务器
async function startServer() {
  try {
    // ── 启动时不做任何初始化 ────────────────────────────────────────
    //
    // 站点启动只做两件事：把数据库连上、判断「初始化过没有」。
    //
    // 刻意不做的事：
    //   - 不接管旧部署遗留的 data/db-config.json —— 数据库参数只有 .env
    //     一个来源，要不要搬、怎么搬，由运维自己决定（文件里是明文密码，
    //     搬完请删掉原文件）。
    //   - 不建表、不灌种子 —— 全新站点的表结构、默认数据、管理员账号，
    //     全部由 /init 向导一次做完（原子、可重试）。
    //
    // 唯一保留的是**已初始化站点的 schema 维护**（幂等补列 + 补种子）：
    // 那是升级路径，不是初始化。判据是双保险 —— .env 里的 INITIALIZED=True
    // 且 users 表里确实有管理员。

    // ① 连数据库（只连，不碰表）
    //
    // 关键：**不能**因为数据库连不上就退出进程。
    // 「数据库连不上」恰恰是最需要 Init 向导的场景 —— 向导要是跟着进程一起没了，
    // 操作者就只能去服务器上手改 .env 再重启，界面化初始化就失去了意义。
    // 这里降级启动：/init 与 /api/init/* 照常可用，
    // 其余依赖数据库的接口由 Init 闸门统一返回 503 并指向 /init。
    let databaseReady = true;
    try {
      await db.connectDatabase();
    } catch (error) {
      databaseReady = false;
      console.error('');
      console.error('  ✖ 数据库连接失败:', error.message);
      console.error('    服务以降级模式启动：/init 向导可用，其余依赖数据库的接口返回 503。');
      console.error('    请打开 /init 按提示修正数据库连接配置。');
      console.error('');
    }

    // ①-b 云端 / 容器自动初始化：AUTO_INIT=1 时在启动阶段按环境变量完成初始化。
    // 仅在「确定未初始化」或「数据库不可达」时尝试；已初始化站点直接跳过。
    // 幂等：中途失败修正环境变量后重启即可重跑；失败不阻止进程启动（/init 仍可救）。
    if (String(process.env.AUTO_INIT || '').trim().toLowerCase() === '1'
      || String(process.env.AUTO_INIT || '').trim().toLowerCase() === 'true') {
      try {
        const preState = await initService.getInitState(db, { force: true });
        if (!preState.installed) {
          const resolved = cloudInit.resolveCloudInitConfig(process.env);
          if (!resolved.ok) {
            console.error('[auto-init] AUTO_INIT=1 但环境变量不完整，跳过自动初始化：');
            for (const item of resolved.errors) {
              console.error(`  - [${item.code}] ${item.message}`);
            }
            console.error('  请在部署环境里补齐 DB_* / ADMIN_USERNAME / ADMIN_PASSWORD 后重启，或手动访问 /init。');
          } else {
            const result = await cloudInit.runCloudInit(
              db,
              Object.assign({}, resolved.config, { persistEnv: resolved.persistEnv }),
              { logger: console }
            );
            initService.invalidateState();
            console.log(`[auto-init] 自动初始化完成（数据库: ${result.database}${result.databaseCreated ? '，新建' : ''}）`);
            if (!resolved.persistEnv) {
              console.log('[auto-init] 当前为环境变量模式（ENV_PERSIST=0），未写 .env；请在部署环境变量中保留 INITIALIZED=True。');
            }
            databaseReady = true;
          }
        }
      } catch (autoInitError) {
        console.error('[auto-init] 自动初始化失败:', autoInitError.message);
        if (autoInitError.failedStep) console.error('[auto-init] 卡在步骤:', autoInitError.failedStep);
        console.error('[auto-init] 服务继续启动，可访问 /init 手动完成初始化。');
      }
    }

    // ② 判定初始化状态（.env 的 INITIALIZED 标志 + users 表的管理员账号）
    let initState = null;
    try {
      initState = await initService.getInitState(db, { force: true });
    } catch (initError) {
      console.error('[init] 初始化状态检查失败:', initError.message);
    }

    // ③ 已初始化的站点 → 做 schema 维护（幂等补列 + 补种子）
    if (initState && initState.installed) {
      try {
        await db.createTablesIfNotExist();
        await db.initDefaultData();
        console.log('Database initialized');
      } catch (error) {
        // 表结构维护失败不影响进程 —— 站点照常跑，缺的东西下次重启再补
        console.error('[startup] 表结构维护失败:', error.message);
      }
    }

    // ④ 未初始化时的提示与告警
    if (initState) {
      if (!initState.installed && (!initState.undetermined || initState.dbUnreachable)) {
        // 两种情况都要提示运维去开向导：
        //   - 确定未初始化（全新部署）
        //   - 数据库连不上（站点是坏的，需要向导改配置来救）
        // 注意：这里**没有**令牌环节 —— Init 令牌机制已整体移除。
        console.log('');
        console.log('  ╔══════════════════════════════════════════════════════╗');
        if (initState.dbUnreachable) {
          console.log('  ║  数据库当前不可用，请打开 /init 修正连接配置         ║');
        } else {
          console.log('  ║  站点尚未完成初始化，请打开 /init 继续               ║');
        }
        console.log('  ╚══════════════════════════════════════════════════════╝');
        console.log('');
      }

      // 有管理员、但 .env 里没有 INITIALIZED=True —— 站点会被判定成「未初始化」：
      // 全站跳 /init、Init 接口打开。必须明确告诉运维怎么修。
      if (initState.adminCount > 0 && !initState.initializedFlag && !initState.undetermined) {
        console.warn('');
        console.warn('  ⚠ 数据库里已有管理员账号，但 .env 里没有 INITIALIZED=True。');
        console.warn('    站点会被判定为「未初始化」，全站将跳转到 /init，Init 接口也会打开。');
        console.warn('    请在 .env 里补一行 INITIALIZED=True 后重启服务。');
        console.warn('');
      }
    }

    // trust proxy: 默认 loopback — 仅信任来自 127.0.0.1 的 X-Forwarded-For（nginx 反代场景）
    // 云端 / 容器直连（无 nginx）可用 TRUST_PROXY=false 关闭，或传具体 hop 数 / 网段。
    // 注: 'loopback' = 仅信任 127.0.0.1/::1,公网直连伪造 XFF 头无效
    // 注意：Express 4 把字符串按「IP / 网段列表」编译（proxy-addr），
    // 所以反代层数必须转成 Number 再传入，否则 '2' 会被当成非法 IP 直接抛异常；
    // 'true' 同理需要转成布尔值。
    const trustProxyRaw = process.env.TRUST_PROXY;
    if (trustProxyRaw === undefined) {
      app.set('trust proxy', 'loopback');
    } else {
      const lowered = String(trustProxyRaw).trim().toLowerCase();
      if (lowered !== 'false' && lowered !== '0' && lowered !== 'off' && lowered !== '') {
        if (lowered === 'true') {
          app.set('trust proxy', true);
        } else if (/^\d+$/.test(lowered)) {
          app.set('trust proxy', parseInt(lowered, 10));
        } else {
          try {
            app.set('trust proxy', trustProxyRaw);
          } catch (trustProxyError) {
            console.warn(`[startup] TRUST_PROXY=${trustProxyRaw} 无效（${trustProxyError.message}），回退为 loopback`);
            app.set('trust proxy', 'loopback');
          }
        }
      }
    }

    // 端口从 .env 读,不走 DB settings(http_port/https_port 列已删除,nginx 终止 SSL 后只需 1 个 HTTP 端口)
    const HTTP_PORT = parseInt(process.env.PORT, 10) || 15000;
    // 读 settings 仅用于启动期可能需要的其他配置；数据库不可用时读不到是正常的，不能因此中断启动
    let settings = null;
    try {
      settings = await db.getSettings();
    } catch (settingsError) {
      console.warn('[startup] 读取站点设置失败:', settingsError.message);
    }

    // 启动 HTTP 服务器 — 默认绑定 127.0.0.1(loopback)而非 0.0.0.0
    // 配套 nginx 反代: 客户端 → nginx(80/443) → 127.0.0.1:15000
    // 绑 loopback 防止公网绕过 nginx 直连,所有流量必经反代(SSL 终止 / gzip / 限流 / HSTS)
    // 云端 / 容器部署（无 nginx 前置）可通过 HOST=0.0.0.0 覆盖。
    const HTTP_HOST = process.env.HOST || '127.0.0.1';
    const server = app.listen(HTTP_PORT, HTTP_HOST, () => {
      console.log(`HTTP Server running at http://${HTTP_HOST}:${HTTP_PORT}${HTTP_HOST === '127.0.0.1' ? ' (behind nginx)' : ''}`);
      if (!databaseReady) {
        console.log('  注意：数据库当前不可用，请打开 /init 修正连接配置。');
      }
    });
    // 显式处理 listen 错误(EADDRINUSE 等不会进入 try/catch,会触发 'error' 事件)
    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        console.error(`FATAL: port ${HTTP_PORT} is already in use. Refusing to start.`);
      } else {
        console.error('FATAL: server listen error:', err);
      }
      process.exit(1);
    });
  } catch (error) {
    console.error('Failed to start server:', error);
    process.exit(1);
  }
}

startServer();
