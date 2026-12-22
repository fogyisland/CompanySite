/* Admin Theme System — 后台主题（b/c/d）与明暗模式的唯一来源。
 *
 * 2026-12-21 调整：
 * - 失败反馈从 alert() 改为 Toast（alert 会被浏览器拦截、阻塞 UI）。
 * - 主题卡片选择器加作用域：页面上同时存在「站点主题卡」和「后台主题卡」，
 *   以前用 .theme-card 一把抓，会把 .selected 误加到站点主题卡上。
 * - 主题初始化失败时保留同步默认值（'b' + light），不阻塞页面渲染。
 */
(function (global) {
  'use strict';

  var VALID_THEMES = ['b', 'c', 'd'];

  /** 提示：优先 Toast，缺失时退化为 console。 */
  function notify(message, type) {
    if (global.Toast && typeof global.Toast[type] === 'function') {
      global.Toast[type](message);
      return;
    }
    if (type === 'error') console.error('[admin-theme]', message);
    else console.warn('[admin-theme]', message);
  }

  /** 后台主题卡片的查询范围：只认明确标记为后台主题的卡片。 */
  function adminThemeCards() {
    return document.querySelectorAll('.admin-theme-card, [data-admin-theme]');
  }

  function syncThemeCards(theme) {
    adminThemeCards().forEach(function (card) {
      var value = card.dataset.adminTheme || card.dataset.theme;
      var selected = value === theme;
      card.classList.toggle('selected', selected);
      card.setAttribute('aria-pressed', selected ? 'true' : 'false');
    });
  }

  // Set defaults synchronously FIRST to prevent FOUC
  document.documentElement.setAttribute('data-theme', 'b');
  document.documentElement.setAttribute('data-mode', 'light');

  /**
   * 主题初始化完成的信号。
   * 设置页需要在主题初始化后再同步卡片高亮；以前只能靠 setTimeout 猜时间（竞态）。
   * 用法：await window.AdminTheme.ready; 或 document.addEventListener('admin-theme-ready', ...)
   */
  var readyResolve;
  var ready = new Promise(function (resolve) { readyResolve = resolve; });

  function markReady() {
    document.documentElement.dispatchEvent(new CustomEvent('admin-theme-ready', {
      bubbles: true,
      detail: {
        theme: document.documentElement.getAttribute('data-theme'),
        mode: document.documentElement.getAttribute('data-mode')
      }
    }));
    readyResolve({
      theme: document.documentElement.getAttribute('data-theme'),
      mode: document.documentElement.getAttribute('data-mode')
    });
  }

  async function initAdminTheme() {
    try {
      const res = await fetch('/api/admin/settings', { credentials: 'include' });
      if (!res.ok) {
        // 未登录 / 无权限：保留默认主题，不打扰用户（后台页面本身有登录闸门）
        markReady();
        return;
      }
      const settings = await res.json();
      document.documentElement.setAttribute('data-theme', settings.admin_theme || 'b');
      document.documentElement.setAttribute('data-mode', settings.admin_dark_mode === '1' ? 'dark' : 'light');
    } catch (e) {
      console.error('[admin-theme] init failed:', e);
    } finally {
      markReady();
    }
  }

  async function setAdminTheme(theme) {
    if (VALID_THEMES.indexOf(theme) === -1) {
      console.error('[admin-theme] 无效主题:', theme);
      notify('无效的后台主题', 'error');
      return false;
    }
    try {
      const res = await fetch('/api/admin/settings', {
        method: 'PUT',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ admin_theme: theme })
      });
      if (!res.ok) {
        const err = await res.json().catch(function () { return {}; });
        notify('主题切换失败：' + (err.error || res.status), 'error');
        return false;
      }
      document.documentElement.setAttribute('data-theme', theme);
      syncThemeCards(theme);
      return true;
    } catch (e) {
      console.error('[admin-theme] setAdminTheme failed:', e);
      notify('主题切换失败', 'error');
      return false;
    }
  }

  async function setAdminDarkMode(enabled) {
    try {
      const res = await fetch('/api/admin/settings', {
        method: 'PUT',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ admin_dark_mode: enabled ? '1' : '0' })
      });
      if (!res.ok) {
        const err = await res.json().catch(function () { return {}; });
        notify('明暗切换失败：' + (err.error || res.status), 'error');
        return false;
      }
      document.documentElement.setAttribute('data-mode', enabled ? 'dark' : 'light');
      return true;
    } catch (e) {
      console.error('[admin-theme] setAdminDarkMode failed:', e);
      notify('明暗切换失败', 'error');
      return false;
    }
  }

  global.AdminTheme = {
    setTheme: setAdminTheme,
    setDarkMode: setAdminDarkMode,
    syncThemeCards: syncThemeCards,
    themes: VALID_THEMES.slice(),
    ready: ready
  };
  // 保持旧的全局函数名，页面里 setAdminTheme(...) / setAdminDarkMode(...) 仍可用
  global.setAdminTheme = setAdminTheme;
  global.setAdminDarkMode = setAdminDarkMode;

  initAdminTheme();
})(window);
