'use strict';

/**
 * 会话存储的错误兜底包装。
 *
 * 背景（一次线上故障）：
 *   /init 向导完成后会写入新的 .env（新的库连接 + 新的会话密钥），
 *   但**运行中的进程不会重载环境变量** —— sessionStore 绑定的连接池
 *   仍指向旧库。此时浏览器带着会话 cookie 请求任何页面，
 *   express-mysql-session 读会话失败 → 错误交给 next(err)
 *   → 全局错误处理器一律 500 → 整站（含 /favicon.ico）全挂。
 *
 * 处理原则：
 *   读会话失败 → 当作「没有会话」处理（fail-closed：受保护页面会跳登录，
 *     而不是放行），同时打日志；
 *   写/删会话失败 → 忽略（这次登录没落库，下次重新登录即可），
 *     不影响页面本身渲染。
 *
 * 也就是说：数据库抖一下，站点表现为「掉登录」，而不是「全站 500」。
 *
 * @param {object} store express-session 的 store（需实现 get/set/destroy）
 * @param {{logger?: object, throttleMs?: number}} [options]
 * @returns {object} 可直接交给 session({ store }) 的包装 store
 */
function createResilientSessionStore(store, options) {
  if (!store || typeof store.get !== 'function') {
    throw new TypeError('createResilientSessionStore 需要一个实现了 get 的 store');
  }

  var opts = options || {};
  var logger = opts.logger || console;
  var throttleMs = typeof opts.throttleMs === 'number' ? opts.throttleMs : 60000;
  var lastLogAt = 0;

  /**
   * 记录错误，但按时间节流 —— 存储持续不可用时不要把日志刷爆。
   *
   * @param {string} scope 出错环节
   * @param {Error} err
   */
  function noteError(scope, err) {
    var now = Date.now();
    if (now - lastLogAt < throttleMs) return;
    lastLogAt = now;
    if (logger && typeof logger.error === 'function') {
      logger.error(
        '[session-store] ' + scope + '失败，已降级处理（会话视为未登录）：'
        + (err && err.message ? err.message : err)
      );
    }
  }

  /**
   * 包装一个「回调风格 + 可能抛异常」的方法。
   *
   * @param {string} method 底层 store 的方法名（get / set / destroy / touch）
   * @param {string} scope 出错环节的中文说明（用于日志）
   * @param {Function} fallback 失败时的兜底回调
   * @returns {Function}
   */
  function guard(method, scope, fallback) {
    return function (/* args */) {
      var args = Array.prototype.slice.call(arguments);

      // 调用方的回调要被**替换**掉，而不是追加一个 ——
      // 底层 store 只认自己位置上的那个回调（get(sid, cb)），
      // 追加在后面的话，错误会直接冒泡回 express-session，兜底形同虚设。
      var cb = function () {};
      if (args.length && typeof args[args.length - 1] === 'function') {
        cb = args.pop();
      }

      var done = false;
      function finish(err, value) {
        if (done) return;
        done = true;
        if (err) {
          noteError(scope, err);
          fallback(cb, err);
          return;
        }
        cb(null, value);
      }

      try {
        store[method].apply(store, args.concat([function (err, value) {
          finish(err, value);
        }]));
      } catch (err) {
        finish(err);
      }
    };
  }

  var resilient = {
    /**
     * 读会话。失败 → 视为没有会话（fail-closed）。
     */
    get: guard('get', '读取会话', function (cb) { cb(null, null); }),

    /**
     * 写会话。失败 → 忽略（这次没落库，页面照常返回）。
     */
    set: guard('set', '写会话', function (cb) { cb(null); }),

    /**
     * 删会话（登出）。失败 → 忽略。
     */
    destroy: guard('destroy', '删除会话', function (cb) { cb(null); }),

    /**
     * 续期。失败 → 忽略（过期时间没延长而已）。
     */
    touch: guard('touch', '续期会话', function (cb) { cb(null); })
  };

  // 其余能力（all / clear / length / createSession …）原样透传。
  //
  // 这里用 Proxy 而不是逐个列举：express-session 除了 get/set/destroy/touch，
  // 还会调用 store.createSession(req, sess)（1.19.0），
  // 并且会把自己的 store.generate 挂到 store 对象上 ——
  // 漏透传任何一个都是「所有请求 500：store.xxx is not a function」。
  // Proxy 让未包装的方法自动落到底层 store，新增方法也不会再漏。
  // 事件方法必须透传：express-session 会用 store.on('disconnect', …)
  // 监听底层连接断开，没有 on 会直接抛 TypeError 起不来。
  // 底层 store 若不是 EventEmitter（最小实现），给出无害的空实现。
  var EVENT_NOOP = function () { return this; };
  var EVENT_FALLBACKS = {
    on: EVENT_NOOP,
    once: EVENT_NOOP,
    off: EVENT_NOOP,
    removeListener: EVENT_NOOP,
    emit: function () { return false; }
  };

  var handler = {
    get: function (target, prop) {
      if (prop in target) return target[prop];
      var value = store[prop];
      if (value === undefined && Object.prototype.hasOwnProperty.call(EVENT_FALLBACKS, prop)) {
        return EVENT_FALLBACKS[prop];
      }
      return value;
    },
    set: function (target, prop, value) {
      target[prop] = value;
      return true;
    }
  };

  var resilient = new Proxy({
    /**
     * 读会话。失败 → 视为没有会话（fail-closed）。
     */
    get: guard('get', '读取会话', function (cb) { cb(null, null); }),

    /**
     * 写会话。失败 → 忽略（这次没落库，页面照常返回）。
     */
    set: guard('set', '写会话', function (cb) { cb(null); }),

    /**
     * 删会话（登出）。失败 → 忽略。
     */
    destroy: guard('destroy', '删除会话', function (cb) { cb(null); }),

    /**
     * 续期。失败 → 忽略（过期时间没延长而已）。
     */
    touch: guard('touch', '续期会话', function (cb) { cb(null); })
  }, handler);

  // 便于排查：把底层 store 挂出来（不参与 express-session 协议）
  resilient.raw = store;

  return resilient;
}

module.exports = { createResilientSessionStore };
