// public/js/admin-sidebar.js
// Admin 侧栏组件：DOM 注入 + 折叠 + submenu + 当前页高亮 + 用户 footer
// 依赖：window.LucideIcons (lucide-icons.js), /api/auth/me, window.SafeHtml (safe-html.js)
// CSS：public/css/admin-sidebar.css
//
// 2026-12-21 调整：
// - 移除菜单搜索框（菜单只有 20 来项，搜索反而占掉首屏高度、还引入「/」全局快捷键冲突）
// - 补齐此前在导航里完全找不到的页面：系统概览、用户软件状态、SSL 证书
// - 当前页落在子菜单里时自动展开父级（以前要靠 localStorage 记住上次展开项）
(function () {
  'use strict';

  const lucide = window.LucideIcons;
  if (!lucide || typeof lucide.icon !== 'function') {
    console.error('[admin-sidebar] lucide-icons.js 未加载，侧栏不渲染');
    return;
  }
  const icon = lucide.icon;

  // ---- Nav 配置 ----
  const NAV = [
    {
      group: '',
      items: [
        { icon: 'layout-dashboard', label: '系统概览', href: '/admin' }
      ]
    },
    {
      group: '动态',
      items: [
        { icon: 'megaphone', label: '动态管理', href: '/admin/news' }
      ]
    },
    {
      group: '运营',
      items: [
        { icon: 'package', label: '产品管理', href: '/admin/product' },
        { icon: 'book-open', label: '产品文档', href: '/admin/product-docs' },
        { icon: 'receipt', label: '订单管理', href: '/admin/orders' },
        { icon: 'download', label: '安装管理', href: '/admin/installations' },
        { icon: 'key', label: '激活管理', href: '/admin/activations' },
        { icon: 'monitor', label: '软件安装', href: '/admin/user-software-status' },
        { icon: 'image', label: '横条管理', href: '/admin/banners' }
      ]
    },
    {
      group: '客户',
      items: [
        { icon: 'mail', label: '邮件订阅', href: '/admin/newsletter' },
        { icon: 'headphones', label: '技术支持', href: '/admin/support' },
        { icon: 'help-circle', label: 'FAQ', href: '/admin/faq' },
        { icon: 'contact', label: 'CardDAV', href: '/admin/carddav' }
      ]
    },
    {
      group: '系统',
      items: [
        {
          icon: 'bar-chart-3',
          label: '系统日志',
          submenu: [
            { label: '登录日志', href: '/admin/logs/login' },
            { label: '操作日志', href: '/admin/logs/operation' },
            { label: '注册日志', href: '/admin/logs/registration' },
            { label: '激活日志', href: '/admin/logs/activation' },
            { label: '数据遥测', href: '/admin/telemetry' }
          ]
        },
        {
          icon: 'settings',
          label: '系统设置',
          submenu: [
            { label: '网站设置', href: '/admin/settings' },
            { label: '数据库', href: '/admin/dbsettings' },
            { label: '安全', href: '/admin/security' },
            { label: '邮件', href: '/admin/email' },
            { label: 'AI 设置', href: '/admin/ai' },
            { label: 'API', href: '/admin/api' },
            { label: 'MCP', href: '/admin/mcp' }
          ]
        }
      ]
    }
  ];

  // 归一化：去掉结尾斜杠，避免 /admin/settings/ 这类地址高亮失效
  const CURRENT_PATH = window.location.pathname.replace(/\/+$/, '') || '/';
  const STORAGE_KEY = 'admin_sidebar_state_v1';
  const COLLAPSE_KEY = 'admin_sidebar_collapsed';
  const MOBILE_QUERY = '(max-width: 768px)';

  // ---- 工具 ----
  function hashColor(str) {
    let h = 0;
    for (let i = 0; i < str.length; i++) h = ((h << 5) - h + str.charCodeAt(i)) | 0;
    const palette = ['#0969da', '#1a7f37', '#9a6700', '#cf222e', '#8250df', '#bf3989'];
    return palette[Math.abs(h) % palette.length];
  }
  // 转义统一走 SafeHtml（public/js/safe-html.js），那里是唯一事实来源。
  // 加载 admin-sidebar.js 的后台页面都同步加载了 safe-html.js，
  // 且本文件是 defer/末尾加载 —— 执行时 SafeHtml 必然已经就绪。
  function escapeHtml(s) {
    if (!window.SafeHtml || typeof window.SafeHtml.escapeHtml !== 'function') {
      throw new Error('SafeHtml 未加载：请在宿主页面引入 /js/safe-html.js');
    }
    return window.SafeHtml.escapeHtml(s);
  }
  function initials(email) {
    if (!email) return '?';
    const local = email.split('@')[0];
    if (!local) return '?';
    // 取首字符；若包含 . 或 _ 则取首两段首字符
    const parts = local.split(/[._-]/);
    if (parts.length >= 2 && parts[0] && parts[1]) {
      return (parts[0][0] + parts[1][0]).toUpperCase();
    }
    return local[0].toUpperCase();
  }

  // ---- 持久化（submenu 展开项 + 滚动位置） ----
  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return { openSubmenu: '', scrollTop: 0 };
      const s = JSON.parse(raw);
      return {
        openSubmenu: typeof s.openSubmenu === 'string' ? s.openSubmenu : '',
        scrollTop: Number.isFinite(s.scrollTop) ? s.scrollTop : 0
      };
    } catch { return { openSubmenu: '', scrollTop: 0 }; }
  }
  function saveState(patch) {
    try {
      const cur = loadState();
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...cur, ...patch }));
    } catch (e) {
      // 隐私模式 / 配额满时 localStorage 会抛错；侧栏照常工作，只是不记忆状态
      console.warn('[admin-sidebar] 状态未能保存：', e);
    }
  }

  // ---- 渲染 ----
  function renderSidebar() {
    return `
      <div class="sb-header">
        <a href="/admin" class="sb-logo">
          <span class="sb-logo-icon" id="header-logo-icon">SV</span>
          <span class="sb-logo-text" id="header-logo-text">管理后台</span>
        </a>
        <button type="button" class="sb-collapse-btn" aria-label="折叠侧栏" title="折叠侧栏 (Ctrl+B)">${icon('chevron-left')}</button>
      </div>
      <nav class="sb-nav" aria-label="后台菜单">
        ${NAV.map(group => `
          <div class="sb-group">
            ${group.group ? `<div class="sb-group-label">${escapeHtml(group.group)}</div>` : ''}
            <ul class="sb-list">
              ${group.items.map(item => renderItem(item)).join('')}
            </ul>
          </div>
        `).join('')}
      </nav>
      <div class="sb-footer">
        <div class="sb-avatar sb-skeleton" id="sb-avatar">&nbsp;</div>
        <div class="sb-user">
          <div class="sb-user-email sb-skeleton" id="sb-user-email">&nbsp;</div>
          <div class="sb-user-actions">
            <a href="/">查看网站</a>
            <a href="/logout">注销</a>
          </div>
        </div>
        <button type="button" class="sb-logout-btn" aria-label="注销" title="注销">${icon('log-out')}</button>
      </div>
    `;
  }

  function renderItem(item) {
    if (item.submenu) {
      const hasActiveChild = item.submenu.some(s => s.href === CURRENT_PATH);
      return `
        <li>
          <a href="#" class="sb-link sb-parent${hasActiveChild ? ' active' : ''}" data-label="${escapeHtml(item.label)}" aria-expanded="false">
            ${icon(item.icon)}
            <span class="sb-label">${escapeHtml(item.label)}</span>
            <span class="sb-chevron">${icon('chevron-right')}</span>
          </a>
          <ul class="sb-submenu">
            ${item.submenu.map(s => `<li><a href="${escapeHtml(s.href)}" class="sb-link${CURRENT_PATH === s.href ? ' active' : ''}"${CURRENT_PATH === s.href ? ' aria-current="page"' : ''}><span class="sb-label">${escapeHtml(s.label)}</span></a></li>`).join('')}
          </ul>
        </li>
      `;
    }
    const isActive = CURRENT_PATH === item.href;
    return `<li><a href="${escapeHtml(item.href)}" class="sb-link${isActive ? ' active' : ''}"${isActive ? ' aria-current="page"' : ''}>${icon(item.icon)}<span class="sb-label">${escapeHtml(item.label)}</span></a></li>`;
  }

  // ---- 行为绑定 ----
  function setSubmenuOpen(link, open) {
    const li = link.closest('li');
    const submenu = li && li.querySelector('.sb-submenu');
    if (!submenu) return;
    submenu.classList.toggle('open', open);
    link.classList.toggle('open', open);
    link.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  // ---- 折叠状态（模块级：子菜单点击需要能解除折叠） ----
  let isCollapsed = false;

  function applyCollapsed(collapsed, persist) {
    isCollapsed = collapsed;
    document.body.classList.toggle('sidebar-collapsed', collapsed);
    if (!persist) return;
    try {
      localStorage.setItem(COLLAPSE_KEY, collapsed ? '1' : '0');
    } catch (e) {
      console.warn('[admin-sidebar] 折叠状态未能保存：', e);
    }
  }

  function bindSubmenuToggles(root) {
    root.querySelectorAll('.sb-parent').forEach(link => {
      link.addEventListener('click', (e) => {
        e.preventDefault();
        // 折叠态下子菜单是 display:none，没有任何办法点开子项
        // （旧的 hover popover 实现里 CSS 选择器写错、且把 HTML 源码当文本渲染，已废弃）。
        // 所以折叠时点父菜单 = 先展开侧栏，再展开这个子菜单。
        if (isCollapsed) applyCollapsed(false, true);
        const li = link.closest('li');
        const isOpen = li.querySelector('.sb-submenu').classList.contains('open');
        // 关闭所有同级（手风琴）
        li.parentElement.querySelectorAll(':scope > li > .sb-submenu.open').forEach(s => s.classList.remove('open'));
        li.parentElement.querySelectorAll(':scope > li > .sb-link.open').forEach(s => {
          s.classList.remove('open');
          s.setAttribute('aria-expanded', 'false');
        });
        setSubmenuOpen(link, !isOpen);
        saveState({ openSubmenu: !isOpen ? (link.dataset.label || '') : '' });
      });
    });
  }

  function bindCollapse(root) {
    const btn = root.querySelector('.sb-collapse-btn');
    if (!btn) return;

    // 初始状态：优先用户偏好；窄屏默认折叠（否则 240px 固定侧栏会吃掉大半屏宽）
    let stored = null;
    try { stored = localStorage.getItem(COLLAPSE_KEY); } catch (e) { console.warn('[admin-sidebar] 读取折叠状态失败：', e); }
    const mq = window.matchMedia ? window.matchMedia(MOBILE_QUERY) : null;
    applyCollapsed(stored === null ? !!(mq && mq.matches) : stored === '1', false);

    btn.addEventListener('click', () => applyCollapsed(!isCollapsed, true));

    // Ctrl+B 折叠/展开（按钮 title 里承诺过这个快捷键，之前并没有实现）
    document.addEventListener('keydown', (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'b') return;
      e.preventDefault();
      applyCollapsed(!isCollapsed, true);
    });

    // 视口变窄时自动折叠（不覆盖用户偏好，除非用户没表过态）
    if (mq && typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', (e) => {
        let pref = null;
        try { pref = localStorage.getItem(COLLAPSE_KEY); } catch (err) { console.warn('[admin-sidebar] 读取折叠状态失败：', err); }
        if (pref === null) applyCollapsed(e.matches, false);
      });
    }
  }

  // 恢复 submenu 展开状态；当前页在某个子菜单里时，强制展开那个父级
  function restoreOpenSubmenu(root) {
    const activeChild = root.querySelector('.sb-submenu .sb-link.active');
    if (activeChild) {
      const parentLink = activeChild.closest('li').parentElement.closest('li')?.querySelector('.sb-parent');
      if (parentLink) setSubmenuOpen(parentLink, true);
      return;
    }
    const want = loadState().openSubmenu;
    if (!want) return;
    const link = Array.from(root.querySelectorAll('.sb-parent')).find(a => a.dataset.label === want);
    if (link) setSubmenuOpen(link, true);
  }

  // 恢复 nav scrollTop（需要 nav 已渲染）
  function restoreScroll(root) {
    const want = loadState().scrollTop;
    const nav = root.querySelector('.sb-nav');
    if (!nav) return;
    if (want) nav.scrollTop = want;
    // 监听 scroll，节流保存（200ms）
    let timer = null;
    nav.addEventListener('scroll', () => {
      clearTimeout(timer);
      timer = setTimeout(() => saveState({ scrollTop: nav.scrollTop }), 200);
    });
  }

  async function loadUser() {
    try {
      const res = await fetch('/api/auth/me', { credentials: 'include' });
      if (!res.ok) return;
      const user = await res.json();
      if (!user.loggedIn) return;
      const email = user.email || user.username || 'admin';
      const avatar = document.getElementById('sb-avatar');
      const emailEl = document.getElementById('sb-user-email');
      if (avatar) {
        avatar.classList.remove('sb-skeleton');
        avatar.textContent = initials(email);
        avatar.style.background = hashColor(email);
      }
      if (emailEl) {
        emailEl.classList.remove('sb-skeleton');
        emailEl.textContent = email;
      }
    } catch (e) {
      // fetch 失败时移除 skeleton class，避免永远闪烁
      document.getElementById('sb-avatar')?.classList.remove('sb-skeleton');
      document.getElementById('sb-user-email')?.classList.remove('sb-skeleton');
      console.warn('[admin-sidebar] failed to load user:', e);
    }
  }

  // 页脚图标按钮以前只有样式、没有任何行为（点了没反应）
  function bindLogout(root) {
    const btn = root.querySelector('.sb-logout-btn');
    if (btn) btn.addEventListener('click', () => { window.location.href = '/logout'; });
  }

  // 站点品牌信息（Logo / 公司名）：统一由侧栏处理。
  // 以前每个页面各自写 loadSettings()，顺带把前台 siteTheme 写进 data-theme，
  // 把后台主题（b/c/d）覆盖掉了；现在页面不再需要 loadSettings()。
  async function loadBranding() {
    if (!window.AdminCore || typeof window.AdminCore.applyBranding !== 'function') {
      console.warn('[admin-sidebar] AdminCore 未加载，跳过品牌信息（请引入 /js/admin-core.js）');
      return;
    }
    try {
      const res = await fetch('/api/settings', { credentials: 'include' });
      if (!res.ok) return;
      window.AdminCore.applyBranding(await res.json());
    } catch (e) {
      console.warn('[admin-sidebar] failed to load branding:', e);
    }
  }

  // ---- 入口 ----
  function mount() {
    // 找 .admin-layout
    const layout = document.querySelector('.admin-layout');
    if (!layout) {
      console.warn('[admin-sidebar] .admin-layout not found, sidebar not mounted');
      return;
    }

    // 创建 sidebar 并插入第一个子元素位置
    const aside = document.createElement('aside');
    aside.className = 'admin-sidebar';
    aside.setAttribute('aria-label', '主导航');
    aside.innerHTML = renderSidebar();
    layout.insertBefore(aside, layout.firstChild);

    // 绑定交互
    bindSubmenuToggles(aside);
    bindCollapse(aside);
    restoreOpenSubmenu(aside);
    restoreScroll(aside);
    bindLogout(aside);
    loadUser();
    loadBranding();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount);
  } else {
    mount();
  }
})();
