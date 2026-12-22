'use strict';

/**
 * 会话存储错误兜底的回归测试。
 *
 * 场景（一次线上故障）：/init 写完新 .env 但进程没重启，
 * sessionStore 绑定的连接池仍指向旧库 → 带 cookie 的每个请求读会话失败
 * → 错误冒泡到全局错误处理器 → 整站 500（连 /favicon.ico 一起挂）。
 *
 * 期望：读会话失败 → 视为「没有会话」，页面照常返回（未登录），
 * 而不是把整个请求打成 500。
 */

const test = require('node:test');
const assert = require('node:assert');
const { createResilientSessionStore } = require('../lib/session-store');

/**
 * 造一个「按回调风格报错」的假 store。
 *
 * @param {Error|null} error 要抛出的错误（null 表示正常返回）
 * @returns {object}
 */
function makeStore(error) {
  return {
    get(sid, cb) { setImmediate(() => cb(error, error ? undefined : { sid })); },
    set(sid, sess, cb) { setImmediate(() => cb(error)); },
    destroy(sid, cb) { setImmediate(() => cb(error)); },
    touch(sid, sess, cb) { setImmediate(() => cb(error)); },
    all(cb) { setImmediate(() => cb(error, [])); },
    clear(cb) { setImmediate(() => cb(error)); },
    length(cb) { setImmediate(() => cb(error, 0)); }
  };
}

/** 收集日志用的假 logger */
function makeLogger() {
  const lines = [];
  return {
    lines,
    error(msg) { lines.push(msg); },
    warn(msg) { lines.push(msg); },
    log(msg) { lines.push(msg); }
  };
}

test('正常读取会话时，值原样透传', async () => {
  const store = createResilientSessionStore(makeStore(null), { logger: makeLogger() });
  const sess = await new Promise((resolve) => store.get('sid-1', (err, value) => resolve(value)));
  assert.deepStrictEqual(sess, { sid: 'sid-1' });
});

test('读取会话失败 → 视为没有会话（不是错误）', async () => {
  const logger = makeLogger();
  const store = createResilientSessionStore(makeStore(new Error('ECONNREFUSED')), { logger });
  const result = await new Promise((resolve) => store.get('sid-1', (err, value) => resolve({ err, value })));
  assert.strictEqual(result.err, null, '不应该把错误继续抛给 express');
  assert.strictEqual(result.value, null, '应当当作没有会话');
  assert.ok(logger.lines.some((l) => l.includes('读取会话失败')), '应当记录一条错误日志');
});

test('写/删/续期会话失败 → 忽略错误，页面照常返回', async () => {
  const logger = makeLogger();
  const store = createResilientSessionStore(makeStore(new Error('ER_ACCESS_DENIED')), { logger });
  const results = await Promise.all([
    new Promise((resolve) => store.set('s', { a: 1 }, (err) => resolve(err))),
    new Promise((resolve) => store.destroy('s', (err) => resolve(err))),
    new Promise((resolve) => store.touch('s', { a: 1 }, (err) => resolve(err)))
  ]);
  for (const err of results) assert.strictEqual(err, null, '写类操作不应把错误抛出去');
});

test('store 同步抛异常时同样被兜住', async () => {
  const logger = makeLogger();
  const throwing = {
    get() { throw new Error('boom'); },
    set(sid, sess, cb) { cb(new Error('boom')); },
    destroy(sid, cb) { cb(new Error('boom')); }
  };
  const store = createResilientSessionStore(throwing, { logger });
  const result = await new Promise((resolve) => store.get('sid', (err, value) => resolve({ err, value })));
  assert.strictEqual(result.err, null);
  assert.strictEqual(result.value, null);
});

test('错误日志按时间节流，避免存储持续不可用时刷爆日志', async () => {
  const logger = makeLogger();
  const store = createResilientSessionStore(makeStore(new Error('down')), {
    logger,
    throttleMs: 60000
  });
  for (let i = 0; i < 50; i += 1) {
    await new Promise((resolve) => store.get('sid', () => resolve()));
  }
  assert.strictEqual(logger.lines.length, 1, '同样错误只应记录一次');
});

test('包装 store 透传 createSession（express-session 的 inflate 会调用它）', () => {
  // express-session 1.19 的 inflate() 会调用 store.createSession(req, sess)。
  // 该方法来自 express-session 的 Store 基类（express-mysql-session 靠 util.inherits 继承）。
  // 包装 store 时若没透传，所有「已登录」的请求都会 500：
  // store.createSession is not a function。
  const raw = {
    get(sid, cb) { cb(null, null); },
    set(sid, sess, cb) { cb(null); },
    destroy(sid, cb) { cb(null); },
    createSession(req, sess) { return sess; }
  };
  const store = createResilientSessionStore(raw, { logger: makeLogger() });
  assert.strictEqual(typeof store.createSession, 'function', 'createSession 必须透传');
  const marker = { id: 'x' };
  assert.strictEqual(store.createSession({}, marker), marker);
});

test('底层 store 没有 on 时给出空实现（express-session 会调用 store.on）', () => {
  const raw = { get(sid, cb) { cb(null, null); }, set(sid, s, cb) { cb(null); }, destroy(sid, cb) { cb(null); } };
  const store = createResilientSessionStore(raw, { logger: makeLogger() });
  assert.strictEqual(typeof store.on, 'function');
  assert.strictEqual(store.on('disconnect', () => {}), store);
});

test('缺少 store 时立即报错（配置错误要早点暴露）', () => {
  assert.throws(() => createResilientSessionStore(null), TypeError);
  assert.throws(() => createResilientSessionStore({}), TypeError);
});
