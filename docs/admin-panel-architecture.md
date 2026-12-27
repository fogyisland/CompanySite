# 后台（管理端）架构与页面开发规约

> 适用版本：2026-12-21 之后的全部后台页面（`public/admin-*.html`）。
> 本文件是后台的「唯一事实来源」索引：新增后台页面请按这里的规约写，
> 不要各自抄一份 `escapeHtml` / `fetch` / `alert`。

---

## 1. 地址与访问控制

| 层次 | 位置 | 职责 |
|---|---|---|
| 规范地址表 | `lib/admin-pages.js` → `ADMIN_PAGES` | `/admin` → `public/admin-overview.html` 等映射 |
| 旧地址跳转 | `lib/admin-pages.js` → `LEGACY_REDIRECTS` | 旧扁平地址（`/admin-orders` 等）302 到新层级地址 |
| 静态文件闸门 | `lib/admin-pages.js` → `adminHtmlGuard` | 在 `express.static` **之前**拦截 `public/` 下任何后台 `.html` |
| 页面路由 | `routes/pages.js` | 按 `ADMIN_PAGES` 注册，**每条都挂 `requireAuth`** |

闸门规则（`adminHtmlGuard`）：

1. 未登录管理员访问任何后台 HTML → `302 /login`；
2. 已登录管理员访问旧文件名（`/admin-orders.html` 等）→ `302` 到规范地址；
3. `admin-product-form.html` 是**片段**（由 `/admin/product` 动态 fetch），只鉴权、不跳转。

> 背景：`express.static` 会把 `public/` 下任意 `.html` 直接吐出去，
> 历史上匿名用户可以拿到全部后台页面骨架与侧栏菜单结构。

## 2. 共享层（页面只管业务，不重复造轮子）

| 文件 | 提供的能力 |
|---|---|
| `public/js/admin-core.js` | `AdminCore.api()`（自动带 cookie、401 跳登录、非 2xx 抛错；`{ withMeta: true }` 返回 `{ data, headers, status }` 便于读 `X-Total-Count`）、`AdminCore.text()`（取 HTML 片段）、`AdminCore.toast()`、`AdminCore.withBusy()`（按钮忙态）、`AdminCore.escapeHtml()`、`AdminCore.formatTime()`、`AdminCore.applyBranding()` |
| `public/js/safe-html.js` | `SafeHtml.escapeHtml / safeImageUrl / safeCssUrl / safeHref / sanitizeHtml / setSafeHtml` |
| `public/js/toast.js` | `Toast.success / info / warn / error`（页面内提示，替代 `alert()`） |
| `public/js/admin-sidebar.js` | 侧栏 DOM 注入、导航、当前页高亮、折叠（Ctrl+B）、子菜单展开、用户信息、品牌信息 |
| `public/js/admin-theme.js` | 后台主题（`b`/`c`/`d`）× 明暗模式；`AdminTheme.ready` 初始化完成信号 |
| `public/js/lucide-icons.js` | 内联 SVG 图标字典（**新增图标必须在这里登记**，否则 `icon()` 返回空串并 warn） |

## 3. 样式层

加载顺序（后台页面统一）：

```
/css/style.css            前台通用样式
/css/themes/theme-variables.css
/css/pages/admin.css      后台组件层（本次重写，唯一一套）
/css/admin-theme.css      主题变量 + 主题相关覆盖（**必须最后加载**才能覆盖组件层）
/css/admin-sidebar.css    侧栏
```

规则：

- **颜色只能来自 `--admin-*` 变量**，禁止硬编码色值（深色模式会失效）；
- 响应式断点里凡涉及 `.admin-main` 的规则**必须写在 `admin-theme.css` 末尾**
  （同特异性下后加载者胜出，写在 `admin.css` 会被 `admin-theme.css` 覆盖）；
- 新增组件类时优先复用既有类；确实要新增，先加到 `public/css/pages/admin.css`
  并在页面里引用类名，不要写内联 `style`。

## 4. 写一个新后台页面的清单

1. 在 `lib/admin-pages.js` 的 `ADMIN_PAGES` 里登记规范地址；
2. `public/admin-<name>.html` 复制现有后台页面的 `<head>`（含下面 4 个脚本）；
3. `<head>` 必须引入：

   ```html
   <link rel="stylesheet" href="/css/pages/admin.css?v=<STAMP>">
   <link rel="stylesheet" href="/css/admin-theme.css?v=<STAMP>">
   <link rel="stylesheet" href="/css/admin-sidebar.css?v=<STAMP>">
   <script src="/js/safe-html.js?v=1"></script>
   <script src="/js/toast.js?v=<STAMP>"></script>
   <script src="/js/admin-core.js?v=<STAMP>"></script>
   ```

4. 结构固定为：

   ```html
   <div class="admin-layout">
     <main class="admin-main">
       <div class="page-header">
         <h1>页面标题</h1>
         <p class="page-desc">一句话说明</p>
         <div class="admin-actions">…操作按钮…</div>
       </div>
       …
     </main>
   </div>
   ```

5. 数据请求一律 `AdminCore.api()`；反馈一律 `AdminCore.toast()`；
   写操作一律 `AdminCore.withBusy()` 包裹按钮；
   需要响应头（分页总数）时用 `AdminCore.api(url, { withMeta: true })`；
   取 HTML 片段用 `AdminCore.text(url)`；
6. 页面**不要**写 `loadSettings()` 里的品牌信息与
   `document.documentElement.setAttribute('data-theme', …)`：
   品牌由侧栏统一处理，后台主题由 `admin-theme.js` 唯一负责。
   （`data-theme` 被前台站点主题占用，混写会互相覆盖。）
7. 表格：`scope="col"` + 外层 `.table-container`（横向滚动）+ 加载/空/错误三态；
8. 转义用 `SafeHtml.escapeHtml()`；属性里的 JS 字符串不要拼 `escapeHtml` 结果
   （浏览器会先解码实体），改用 `data-*` + 事件委托。

## 5. 缓存版本号

静态资源带 7 天 `immutable` 缓存，**改动必须升 `?v=`**：

- 改 `public/js/**` 或 `public/css/**` → 升对应脚本/样式的 `?v=`；
- 批量升版：改完共享层后统一跑一次版本号脚本，确保 25 个后台页面引用一致；
- 注意 `public/js/lucide-icons.js` 与 `public/js/admin-theme.js` 早期**没有** `?v=`，
  浏览器会一直用 7 天前的旧副本 —— 改动这两处必须先补版本号。

## 6. 质量门禁与部署

```bash
npm run lint               # node --check 全部 JS（含 public/js）
npm test                   # node --test "test/*.test.js"
node scripts/sync-up.js    # 生成部署包：Up/Server（网站端）+ Up/application（桌面端）并校验
```

- **部署主流程是 `git pull`**：服务器上执行 `git pull` 后重启进程即可（见 DEPLOY.md）。
  仓库里只有一份源码，不存在「改了忘了同步」的问题。
- `Up/` 是**可选的本地部署包**（用于「只上传目录」式的部署），由 `scripts/sync-up.js` 生成：
  - `Up/Server/`：网站端 Release 部署副本，从源码逐文件镜像并做 SHA256 校验，
    脚本会顺带清掉副本里源已删除的文件（例如已下线的 `admin.html`），
    避免服务器继续对外提供旧页面；
  - `Up/application/`：本地桌面程序，由 `dotnet publish -c Release -r win-x64 --self-contained true` 发布生成，
    包含 `SiteManager.exe`、内置 .NET 运行时与 `Editor/` 富文本资源（目标机器无需安装 .NET）。
  用完可以随时删掉：`node scripts/sync-up.js` 可随时重建。
- `Up/` 不进版本库（已在 .gitignore 中）。
- 后端/路由改动需要**重启服务**才生效；纯静态资源改动即时生效。
