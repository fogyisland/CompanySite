'use strict';

/**
 * 端到端验证：会话存储不可用时，页面必须照常返回（而不是整站 500）。
 *
 * 复现的是一次线上故障：
 *   /init 写完新 .env 但进程没重启 → sessionStore 的连接池仍指向旧库
 *   → 带 cookie 的每个请求读会话失败 → 错误冒泡 → 全局错误处理器 → 整站 500
 *   （连 /favicon.ico 一起挂，浏览器控制台一片红）
 *
 * 这里用真实的 express + express-session，挂一个「必定失败」的 store，
 * 断言页面仍然返回 200，且错误被降级成「未登录」。
 */

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const express = require('express');
const session = require('express-session');
const { createResilientSessionStore } = require('../lib/session-store');



/** 起一个临时服务，返回 { url, close } */
function startServer(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => {
          // fetch 默认走 keep-alive，不主动断开的话 close() 会一直等下去
          if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
          server.close(r);
        })
      });
    });
  });
}

test('会话存储不可用时，页面仍返回 200（不整站 500）', async () => {
  const failingStore = {
    get(sid, cb) { setImmediate(() => cb(new Error('ER_BAD_DB_ERROR'))); },
    set(sid, sess, cb) { setImmediate(() => cb(new Error('ER_BAD_DB_ERROR'))); },
    destroy(sid, cb) { setImmediate(() => cb(new Error('ER_BAD_DB_ERROR'))); }
  };

  const app = express();
  app.use(session({
    store: createResilientSessionStore(failingStore, { logger: { error() {}, warn() {}, log() {} } }),
    secret: 'test-secret',
    resave: false,
    saveUninitialized: false,
    cookie: { maxAge: 60000 }
  }));
  app.get('/page', (req, res) => {
    res.json({ ok: true, loggedIn: Boolean(req.session && req.session.userId) });
  });
  // 模拟站点里常见的全局错误处理器
  app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    res.status(500).json({ error: '服务器内部错误' });
  });

  const server = await startServer(app);
  try {
    const res = await fetch(`${server.url}/page`, {
      headers: { Cookie: 'connect.sid=s%3Aabc.def' }
    });
    assert.strictEqual(res.status, 200, '存储不可用不应把请求打成 500');
    const body = await res.json();
    assert.strictEqual(body.ok, true);
    assert.strictEqual(body.loggedIn, false, '读不到会话时按未登录处理（fail-closed）');
  } finally {
    await server.close();
  }
});

test('会话存储不可用时，受保护页面跳登录而不是 500', async () => {  const failingStore = {
    get(sid, cb) { setImmediate(() => cb(new Error('ECONNREFUSED'))); },
    set(sid, sess, cb) { setImmediate(() => cb(new Error('ECONNREFUSED'))); },
    destroy(sid, cb) { setImmediate(() => cb(new Error('ECONNREFUSED'))); }
  };

  const app = express();
  app.use(session({
    store: createResilientSessionStore(failingStore, { logger: { error() {}, warn() {}, log() {} } }),
    secret: 'test-secret',
    resave: false,
    saveUninitialized: false,
    cookie: { maxAge: 60000 }
  }));
  app.get('/admin', (req, res) => {
    if (!req.session || !req.session.userId) return res.redirect(302, '/login');
    res.json({ ok: true });
  });
  app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    res.status(500).json({ error: '服务器内部错误' });
  });

  const server = await startServer(app);
  try {
    const res = await fetch(`${server.url}/admin`, {
      headers: { Cookie: 'connect.sid=s%3Aabc.def' },
      redirect: 'manual'
    });
    assert.strictEqual(res.status, 302, '应当跳登录');
    assert.strictEqual(res.headers.get('location'), '/login');
  } finally {
    await server.close();
  }
});
