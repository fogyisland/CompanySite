/**
 * 后台页面的公共运行时 —— 唯一事实来源。
 *
 * 背景：30 个后台页面各自抄了一份 fetch + alert + 按钮禁用逻辑，抄出来的版本互不一致：
 *   - 有的请求不判断 res.ok，后端 500 时界面毫无反应（静默失败）
 *   - 有的遇到 401 只显示「加载失败」，不跳登录
 *   - 有的用 alert()，有的用 Toast，有的用页面内 .message
 *   - 保存按钮不禁用，可以连点重复提交
 * 这里把四件事收成一处：请求、反馈、按钮忙态、品牌信息。
 *
 * 依赖（宿主页面需在 <head> 里引入）：
 *   /js/safe-html.js  —— 转义与富文本净化
 *   /js/toast.js      —— 页面内提示（可选，缺失时退化为 console）
 *
 * 用法：
 *   const list = await AdminCore.api('/api/admin/products?pageSize=100');
 *   await AdminCore.api('/api/products/12', { method: 'DELETE' });
 *   const { data, headers } = await AdminCore.api('/api/activations?limit=50', { withMeta: true });
 *   const total = headers.get('X-Total-Count');
 *   const html = await AdminCore.text('/admin-product-form.html?v=1');
 *   AdminCore.toast('已保存', 'success');
 *   await AdminCore.withBusy(saveBtn, async () => { ... });
 *   AdminCore.escapeHtml(row.name);   // 转义（转发 SafeHtml）
 *   AdminCore.formatTime(row.created_at); // 时间格式化（非法值显示「—」）
 */
(function (global) {
  'use strict';

  /** 登录页地址：401 时统一跳这里。 */
  var LOGIN_URL = '/login';

  /**
   * 统一的 JSON 请求。
   *
   * - 自动带 cookie
   * - 401 → 跳登录页（抛出的错误带 isAuthError，调用方不必再处理跳转）
   * - 非 2xx → 抛出 Error，message 优先取后端返回的 error 字段
   * - 204 / 空响应体 → 返回 null
   * - options.withMeta === true → 返回 { data, headers, status }（需要读响应头时用）
   *
   * @param {string} url
   * @param {object} [options] 同 fetch 选项；body 为对象时自动 JSON 序列化
   * @returns {Promise<any>}
   */
  async function api(url, options) {
    var opts = Object.assign({ credentials: 'include' }, options || {});
    var wantsMeta = opts.withMeta === true;
    delete opts.withMeta;
    var headers = Object.assign({}, opts.headers || {});

    if (opts.body && typeof opts.body === 'object' && !(opts.body instanceof FormData)) {
      headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(opts.body);
    }
    opts.headers = headers;

    var response = await fetch(url, opts);

    if (response.status === 401) {
      global.location.href = LOGIN_URL;
      var authError = new Error('登录已过期，正在跳转登录页');
      authError.isAuthError = true;
      authError.status = 401;
      throw authError;
    }

    var payload = null;
    var contentType = response.headers.get('content-type') || '';
    if (response.status !== 204 && contentType.indexOf('application/json') !== -1) {
      payload = await response.json().catch(function () { return null; });
    }

    if (!response.ok) {
      var message = (payload && (payload.error || payload.message)) || ('请求失败（HTTP ' + response.status + '）');
      var error = new Error(message);
      error.status = response.status;
      error.payload = payload;
      throw error;
    }

    if (wantsMeta) {
      return { data: payload, headers: response.headers, status: response.status };
    }

    return payload;
  }

  /**
   * 取文本响应（HTML 片段、CSV 等）。
   * 与 api() 同样处理 401 与非 2xx，避免页面里再写一份 fetch 判断。
   *
   * @param {string} url
   * @param {object} [options]
   * @returns {Promise<string>}
   */
  async function text(url, options) {
    var opts = Object.assign({ credentials: 'include' }, options || {});
    opts.headers = Object.assign({}, opts.headers || {});

    var response = await fetch(url, opts);

    if (response.status === 401) {
      global.location.href = LOGIN_URL;
      var authError = new Error('登录已过期，正在跳转登录页');
      authError.isAuthError = true;
      authError.status = 401;
      throw authError;
    }

    if (!response.ok) {
      var error = new Error('请求失败（HTTP ' + response.status + '）');
      error.status = response.status;
      throw error;
    }

    return response.text();
  }

  /**
   * 页面内提示。优先走 Toast（toast.js），缺失时退化为 console，避免 alert 阻塞。
   *
   * @param {string} message
   * @param {'success'|'info'|'warn'|'error'} [type]
   */
  function toast(message, type) {
    var kind = type || 'info';
    if (global.Toast && typeof global.Toast[kind] === 'function') {
      global.Toast[kind](message);
      return;
    }
    if (kind === 'error') console.error('[admin]', message);
    else console.log('[admin]', message);
  }

  /**
   * 按钮忙态：执行期间禁用并显示进行中文案，结束后还原。
   * 防止重复提交（群发邮件、删除、保存都曾因此出过多发/重复写的问题）。
   *
   * @param {HTMLButtonElement|null} button
   * @param {() => Promise<any>} task
   * @param {string} [busyText]
   */
  async function withBusy(button, task, busyText) {
    if (!button) return task();

    var originalText = button.textContent;
    var wasDisabled = button.disabled;
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    if (busyText) button.textContent = busyText;

    try {
      return await task();
    } finally {
      button.disabled = wasDisabled;
      button.removeAttribute('aria-busy');
      button.textContent = originalText;
    }
  }

  /**
   * 站点品牌信息（Logo / 公司名）应用到侧栏。
   * 侧栏由 admin-sidebar.js 注入，这里由它调用；页面不要再各写一份 loadSettings()。
   *
   * @param {{companyName?: string, logo?: string}} settings
   */
  function applyBranding(settings) {
    if (!settings) return;
    var logoIcon = document.getElementById('header-logo-icon');
    var logoText = document.getElementById('header-logo-text');

    if (settings.companyName && logoText) {
      logoText.textContent = settings.companyName + ' 管理后台';
    }

    var logoUrl = global.SafeHtml ? global.SafeHtml.safeImageUrl(settings.logo) : '';
    if (logoUrl && logoIcon) {
      var img = document.createElement('img');
      img.src = logoUrl;
      img.alt = 'Logo';
      img.id = 'header-logo-icon';
      img.style.height = '28px';
      img.style.width = 'auto';
      logoIcon.replaceWith(img);
    }
  }

  /**
   * HTML 转义：转发到 SafeHtml（唯一事实来源）。
   * 页面里不要再各自实现一份 escapeHtml —— 抄出来的版本有的不转义引号。
   *
   * @param {*} value
   * @returns {string}
   */
  function escapeHtml(value) {
    if (global.SafeHtml && typeof global.SafeHtml.escapeHtml === 'function') {
      return global.SafeHtml.escapeHtml(value);
    }
    var text = value === null || value === undefined ? '' : String(value);
    var map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
    return text.replace(/[&<>"']/g, function (ch) { return map[ch]; });
  }

  /**
   * 时间格式化（带兜底）：非法日期统一显示「—」，不再出现 "Invalid Date"。
   *
   * @param {string|number|Date|null|undefined} value
   * @returns {string}
   */
  function formatTime(value) {
    if (value === null || value === undefined || value === '') return '—';
    var date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return '—';
    return date.toLocaleString('zh-CN');
  }

  global.AdminCore = {
    api: api,
    text: text,
    toast: toast,
    withBusy: withBusy,
    applyBranding: applyBranding,
    escapeHtml: escapeHtml,
    formatTime: formatTime
  };
})(window);
