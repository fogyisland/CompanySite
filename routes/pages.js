'use strict';

/**
 * 静态页面路由：把 public/ 下的 HTML 按路径发给浏览器。
 *
 * 从 server.js 抽出（拆分巨型单体）。publicDir 由调用方传入，
 * 不在这里猜路径；注册顺序必须与拆分前保持一致。
 *
 * @param {import('express').Express} app
 * @param {{publicDir: string}} options
 */

const path = require('path');
const { ADMIN_PAGES, LEGACY_REDIRECTS } = require('../lib/admin-pages');

module.exports = function registerPageRoutes(app, options) {
  const publicDir = options && options.publicDir;
  if (!publicDir) throw new TypeError('registerPageRoutes 需要 publicDir');

  // 后台页面必须登录管理员才能拿到 HTML：
  // 以前这些路由直接 sendFile，匿名用户也能看到后台页面结构（数据接口另有鉴权）。
  const requireAuth = options && options.requireAuth;
  if (typeof requireAuth !== 'function') {
    throw new TypeError('registerPageRoutes 需要 requireAuth（后台页面鉴权）');
  }

  // 关于页（历史上注册在 API 路由之前；路径互不重叠，顺序不影响行为）
  app.get('/about', (req, res) => {
    res.sendFile(path.join(publicDir, 'about.html'));
  });

  app.get('/', (req, res) => {
    res.sendFile(path.join(publicDir, 'index.html'));
  });
  
  app.get('/product/:id', (req, res) => {
    res.sendFile(path.join(publicDir, 'product.html'));
  });
  
  app.get('/contact', (req, res) => {
    res.sendFile(path.join(publicDir, 'contact.html'));
  });
  
  app.get('/support', (req, res) => {
    res.sendFile(path.join(publicDir, 'support.html'));
  });
  
  app.get('/login', (req, res) => {
    res.sendFile(path.join(publicDir, 'login.html'));
  });

  // 用户页面路由
  app.get('/user-register', (req, res) => {
    res.sendFile(path.join(publicDir, 'user-register.html'));
  });
  
  app.get('/user-forgot-password', (req, res) => {
    res.sendFile(path.join(publicDir, 'user-forgot-password.html'));
  });
  
  app.get('/user-center', (req, res) => {
    res.sendFile(path.join(publicDir, 'user-center.html'));
  });
  
  app.get('/order-detail', (req, res) => {
    res.sendFile(path.join(publicDir, 'order-detail.html'));
  });
  
  app.get('/checkout', (req, res) => {
    res.sendFile(path.join(publicDir, 'checkout.html'));
  });
  
  // 新增页面路由
  app.get('/privacy', (req, res) => {
    res.sendFile(path.join(publicDir, 'privacy.html'));
  });
  
  app.get('/terms', (req, res) => {
    res.sendFile(path.join(publicDir, 'terms.html'));
  });
  
  app.get('/license', (req, res) => {
    res.sendFile(path.join(publicDir, 'license.html'));
  });
  
  app.get('/help', (req, res) => {
    res.sendFile(path.join(publicDir, 'help.html'));
  });
  
  // 产品文档详情页 - 公开
  app.get('/doc/:productSlug/:docSlug', (req, res) => {
    res.sendFile(path.join(publicDir, 'doc.html'));
  });
  
  app.get('/docs', (req, res) => {
    res.sendFile(path.join(publicDir, 'docs.html'));
  });
  
  app.get('/faq', (req, res) => {
    res.sendFile(path.join(publicDir, 'faq.html'));
  });

  // ============ 后台页面路由 ============
  //
  // 规范地址是层级结构：/admin（概览）与 /admin/<子项>。
  // 文件仍是 public/admin-*.html，URL 与文件名解耦。
  // 映射表在 lib/admin-pages.js（静态文件闸门共用同一份）。
  for (const [urlPath, file] of ADMIN_PAGES) {
    app.get(urlPath, requireAuth, (req, res) => {
      res.sendFile(path.join(publicDir, file));
    });
  }

  // 旧扁平地址 → 新层级地址（302，保留书签与历史链接）
  for (const [oldPath, newPath] of Object.entries(LEGACY_REDIRECTS)) {
    app.get(oldPath, (req, res) => {
      res.redirect(302, newPath);
    });
  }
};
