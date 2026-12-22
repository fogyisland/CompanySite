'use strict';

/**
 * 后台页面的「地址 ↔ 文件」映射，以及历史地址的跳转表。
 *
 * 抽成独立模块的原因：路由层（routes/pages.js）与静态文件闸门
 * （server.js 里 express.static 之前）需要同一份映射，
 * 各写一份必然漂移 —— 之前 /admin/list 就是这样变成孤儿路由的。
 *
 * 规范地址是层级结构：/admin（概览）与 /admin/<子项>。
 * 文件仍是 public/admin-*.html，URL 与文件名解耦。
 */

/** 规范后台地址 → public/ 下的文件名 */
const ADMIN_PAGES = [
  ['/admin', 'admin-overview.html'],
  ['/admin/news', 'admin-news.html'],
  ['/admin/product', 'admin-product.html'],
  ['/admin/product-docs', 'admin-product-docs.html'],
  ['/admin/orders', 'admin-orders.html'],
  ['/admin/activations', 'admin-activations.html'],
  ['/admin/installations', 'admin-installations.html'],
  ['/admin/user-software-status', 'admin-user-software-status.html'],
  ['/admin/telemetry', 'admin-telemetry.html'],
  ['/admin/faq', 'admin-faq.html'],
  ['/admin/support', 'admin-support.html'],
  ['/admin/banners', 'admin-banners.html'],
  ['/admin/settings', 'admin-settings.html'],
  ['/admin/api', 'admin-api.html'],
  ['/admin/dbsettings', 'admin-dbsettings.html'],
  ['/admin/security', 'admin-security.html'],
  ['/admin/email', 'admin-email.html'],
  ['/admin/newsletter', 'admin-newsletter.html'],
  ['/admin/ai', 'admin-ai.html'],
  ['/admin/mcp', 'admin-mcp.html'],
  ['/admin/carddav', 'admin-carddav.html'],
  ['/admin/logs/login', 'admin-log-login.html'],
  ['/admin/logs/operation', 'admin-log-operation.html'],
  ['/admin/logs/registration', 'admin-log-registration.html'],
  ['/admin/logs/activation', 'admin-log-activation.html']
];

/** 旧扁平地址 → 新层级地址（302，保留书签与历史链接） */
const LEGACY_REDIRECTS = {
  '/admin-overview': '/admin',
  '/admin-news': '/admin/news',
  '/admin-product': '/admin/product',
  '/admin-product-docs': '/admin/product-docs',
  // 旧「产品管理」列表页已并入 /admin/product
  '/admin-list': '/admin/product',
  '/admin/list': '/admin/product',
  '/admin-orders': '/admin/orders',
  '/admin-activations': '/admin/activations',
  '/admin-installations': '/admin/installations',
  '/admin-user-software-status': '/admin/user-software-status',
  '/admin-telemetry': '/admin/telemetry',
  '/admin-faq': '/admin/faq',
  '/admin-support': '/admin/support',
  '/admin-banners': '/admin/banners',
  '/admin-settings': '/admin/settings',
  // SSL 证书功能已于 2026-12-22 从全站移除（TLS 由 Nginx 终止）
  '/admin/ssl': '/admin/settings',
  '/admin-ssl': '/admin/settings',
  '/admin-ssl.html': '/admin/settings',
  '/admin-api': '/admin/api',
  '/admin-dbsettings': '/admin/dbsettings',
  '/admin-security': '/admin/security',
  '/admin-email': '/admin/email',
  '/admin-newsletter': '/admin/newsletter',
  '/admin-ai': '/admin/ai',
  '/admin-mcp': '/admin/mcp',
  '/admin-carddav': '/admin/carddav',
  '/admin-log-login': '/admin/logs/login',
  '/admin-log-operation': '/admin/logs/operation',
  '/admin-log-registration': '/admin/logs/registration',
  '/admin-log-activation': '/admin/logs/activation',
  // 旧版独立产品管理页（已删除）
  '/ProductManagement': '/admin/product'
};

/**
 * 直接命中 public/ 下后台 HTML 文件的地址 → 规范地址。
 *
 * express.static 会把 public/ 里的任意 .html 直接吐出去，
 * 后台页面因此可以被匿名访问、也可以绕过规范地址；这里统一收口。
 */
const ADMIN_HTML_REDIRECTS = {
  '/admin.html': '/admin/product',
  '/admin-overview.html': '/admin',
  '/admin-news.html': '/admin/news',
  '/admin-product.html': '/admin/product',
  '/admin-product-docs.html': '/admin/product-docs',
  '/admin-list.html': '/admin/product',
  '/admin-orders.html': '/admin/orders',
  '/admin-activations.html': '/admin/activations',
  '/admin-installations.html': '/admin/installations',
  '/admin-user-software-status.html': '/admin/user-software-status',
  '/admin-telemetry.html': '/admin/telemetry',
  '/admin-faq.html': '/admin/faq',
  '/admin-support.html': '/admin/support',
  '/admin-banners.html': '/admin/banners',
  '/admin-settings.html': '/admin/settings',
  // SSL 证书页面已下线，旧地址指向网站设置
  '/admin-ssl.html': '/admin/settings',
  '/admin-api.html': '/admin/api',
  '/admin-dbsettings.html': '/admin/dbsettings',
  '/admin-security.html': '/admin/security',
  '/admin-email.html': '/admin/email',
  '/admin-newsletter.html': '/admin/newsletter',
  '/admin-ai.html': '/admin/ai',
  '/admin-mcp.html': '/admin/mcp',
  '/admin-carddav.html': '/admin/carddav',
  '/admin-log-login.html': '/admin/logs/login',
  '/admin-log-operation.html': '/admin/logs/operation',
  '/admin-log-registration.html': '/admin/logs/registration',
  '/admin-log-activation.html': '/admin/logs/activation',
  '/productmanagement.html': '/admin/product'
};

/**
 * 后台 HTML 文件名（不含 public/ 前缀）集合。
 * 用于闸门判断「这个 .html 是不是后台页面」。
 */
const ADMIN_HTML_FILES = new Set(ADMIN_PAGES.map(([, file]) => file.toLowerCase()));

/**
 * 静态文件闸门：拦住对 public/ 下后台 HTML 的直接访问。
 *
 * - 未登录管理员 → 跳 /login（后台页面结构不该对匿名用户可见）
 * - 已登录管理员 → 规范地址直接 302 过去，避免两套入口
 * - 页面片段（如 admin-product-form.html，由 /admin/product 动态加载）
 *   只做鉴权，不跳转
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
function adminHtmlGuard(req, res, next) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();

  const fileName = req.path.replace(/^\//, '').toLowerCase();
  if (!fileName.endsWith('.html')) return next();

  const canonical = ADMIN_HTML_REDIRECTS[`/${fileName}`];
  const isAdminHtml = Boolean(canonical) || ADMIN_HTML_FILES.has(fileName) || fileName.startsWith('admin-');
  if (!isAdminHtml) return next();

  if (!req.session || !req.session.isAdmin) {
    return res.redirect(302, '/login');
  }
  if (canonical) {
    return res.redirect(302, canonical);
  }
  return next();
}

module.exports = {
  ADMIN_PAGES,
  LEGACY_REDIRECTS,
  ADMIN_HTML_REDIRECTS,
  ADMIN_HTML_FILES,
  adminHtmlGuard
};
