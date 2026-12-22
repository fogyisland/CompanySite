# 云端部署与初始化指南

站点支持三种初始化方式，共用同一套校验规则（`lib/init-policy.js`）与落盘逻辑
（`lib/env-config-service.js`）：

| 方式 | 适用场景 | 入口 |
|------|----------|------|
| 浏览器向导 | 本地 / 有公网访问的服务器 | `GET /init`（四页向导，一次原子提交） |
| 命令行脚本 | CI/CD、K8s Job、SSH 一次性初始化 | `npm run init:cloud`（`scripts/init-cloud.js`） |
| 启动自动初始化 | 容器 / 无状态云主机（环境变量注入） | `AUTO_INIT=1` + `DB_*` / `ADMIN_*` 环境变量 |

三种方式执行同一串步骤，全部**幂等**：

```
测试数据库服务器连接 → 建库（不存在才建）→ 写配置（.env 或进程环境）
→ 建表 + 灌默认数据 → 创建首个管理员 → 写网站设定 → 写 INITIALIZED=True
```

> 「已初始化」的判据始终是**双保险**：`INITIALIZED=True`（`.env` 文件或进程环境变量）
> **且** `users` 表里存在 `is_admin=1` 的账号。初始化完成后 `/init` 与 `/api/init/*` 永久关闭（403/302）。

---

## 1. 命令行一次性初始化（`npm run init:cloud`）

适合在部署流水线里、或在容器外通过 SSH 对目标数据库执行一次初始化。

```bash
# 在项目目录下执行（会读取 .env 作为默认值，显式环境变量优先）
DB_HOST=127.0.0.1 \
DB_PORT=3306 \
DB_USER=booming \
DB_PASSWORD='your-db-password' \
DB_NAME=booming \
ADMIN_USERNAME=admin \
ADMIN_PASSWORD='Admin12345' \
ADMIN_EMAIL=admin@example.com \
SITE_NAME='博铭科技' \
npm run init:cloud
```

查看全部参数：

```bash
npm run init:cloud -- --help
```

| 环境变量 | 必填 | 说明 |
|----------|------|------|
| `DB_HOST` | 是 | MySQL 主机 |
| `DB_PORT` | 否 | 默认 `3306` |
| `DB_USER` | 是 | MySQL 用户（需要建库/建表权限） |
| `DB_PASSWORD` | 否 | MySQL 密码 |
| `DB_NAME` | 是 | 目标库名；不存在会自动创建（只允许字母/数字/下划线/连字符） |
| `ADMIN_USERNAME` | 是 | 3~32 位字母、数字、下划线、点或连字符 |
| `ADMIN_PASSWORD` | 是 | 至少 8 位，且同时包含字母和数字（bcrypt 72 字节上限） |
| `ADMIN_EMAIL` | 否 | 管理员邮箱 |
| `SITE_NAME` | 否 | 站点名称，留空用默认值 |
| `SITE_LOGO` | 否 | 仅接受 `/uploads/logo.<jpg|jpeg|png|gif|webp>` |
| `ENV_PERSIST` | 否 | 默认 `1`：写入项目根目录 `.env`；设 `0`：只应用到当前进程（只读文件系统 / 纯环境变量部署） |

脚本执行完毕会打印每一步的结果；中途失败（例如 MySQL 权限不足）修正后**直接重跑**即可，
已完成的步骤会自动跳过。

> `ENV_PERSIST=0` 时不写 `.env`，因此部署环境变量里必须保留 `DB_*` 与 `INITIALIZED=True`，
> 否则下一次重启进程时 `INITIALIZED` 标志不存在，站点会被判成「未初始化」并跳转 `/init`。

---

## 2. 启动自动初始化（`AUTO_INIT=1`）

容器 / 云主机推荐方式：把配置全部放在环境变量里，进程启动时自动完成初始化。

```bash
HOST=0.0.0.0 \
PORT=15000 \
TRUST_PROXY=false \
DB_HOST=mysql \
DB_PORT=3306 \
DB_USER=booming \
DB_PASSWORD='your-db-password' \
DB_NAME=booming \
SESSION_SECRET='<随机 48 字节 base64>' \
CRON_TOKEN='<随机 32 字节 hex>' \
INITIALIZED=True \
AUTO_INIT=1 \
ADMIN_USERNAME=admin \
ADMIN_PASSWORD='Admin12345' \
ADMIN_EMAIL=admin@example.com \
SITE_NAME='博铭科技' \
ENV_PERSIST=0 \
node server.js
```

行为说明：

1. 先按 `DB_*` 连库；连不上不会退出，会进入降级模式（`/init` 可用）。
2. `AUTO_INIT=1` 时检查初始化状态；**已初始化站点直接跳过**，不会重复建管理员。
3. 未初始化时按 `DB_*` / `ADMIN_*` / `SITE_*` 环境变量执行与 `/init` 相同的原子步骤。
4. 自动初始化失败不会阻止进程启动，错误会打印到日志（含卡在哪一步），可修正环境变量后重启，
   或打开 `/init` 手动完成。
5. 首次启动建议设置 `INITIALIZED=True` 与 `ENV_PERSIST=0`（容器内 `.env` 可能位于只读层或随容器销毁）。
   如果希望写入 `.env`，请确保 `/app`（或站点目录）可写并挂载持久卷，且不要设置 `ENV_PERSIST=0`。

> 已经用 `/init` 向导或 `npm run init:cloud` 初始化过的库，再设置 `AUTO_INIT=1` 是安全的：
> 状态判定为 `installed=true` 后自动初始化整段跳过。

---

## 3. Docker / Docker Compose

仓库自带 `Dockerfile`、`.dockerignore` 与 `docker-compose.yml`（MySQL 8 + 应用，应用容器启动时
通过 `AUTO_INIT=1` 自动初始化）。

```bash
# 1) 准备环境变量（至少改掉数据库密码、管理员密码、SESSION_SECRET、CRON_TOKEN）
cp .env.example .env   # 或直接 export 以下变量
export MYSQL_ROOT_PASSWORD='change-me-root'
export DB_PASSWORD='change-me-db'
export ADMIN_USERNAME=admin
export ADMIN_PASSWORD='Admin12345'
export SESSION_SECRET="$(node -e "console.log(require('crypto').randomBytes(48).toString('base64'))")"
export CRON_TOKEN="$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")"

# 2) 构建并启动
docker compose up -d --build

# 3) 查看初始化日志
docker compose logs -f app
```

`docker-compose.yml` 默认使用 `ENV_PERSIST=0` + `INITIALIZED=True`（纯环境变量模式，容器文件系统可只读），
并将 `public/uploads`、`data`、`logs`、`backups` 挂载为命名卷。

不用 Compose 时：

```bash
docker build -t booming-www .
docker run -d --name booming-www \
  -p 15000:15000 \
  -e HOST=0.0.0.0 -e TRUST_PROXY=false \
  -e DB_HOST=host.docker.internal -e DB_PORT=3306 -e DB_USER=booming \
  -e DB_PASSWORD='***' -e DB_NAME=booming \
  -e SESSION_SECRET='***' -e CRON_TOKEN='***' -e INITIALIZED=True \
  -e AUTO_INIT=1 -e ENV_PERSIST=0 \
  -e ADMIN_USERNAME=admin -e ADMIN_PASSWORD='Admin12345' \
  -v booming-uploads:/app/public/uploads \
  booming-www
```

> 镜像内已安装 `mysql-client`（`mysqldump` / `mysql`），备份功能在 Linux 容器里可直接工作；
> 若使用外部 MySQL 客户端路径，可用 `MYSQL_BIN_DIR` 指定。

---

## 4. 云端相关的环境变量

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `HOST` | `127.0.0.1` | 监听地址。默认只绑本机（配合 Nginx 反代）；容器 / 云主机直连时设为 `0.0.0.0` |
| `TRUST_PROXY` | `loopback` | Express `trust proxy`。默认只信任 127.0.0.1 传来的 `X-Forwarded-For`；无 Nginx 直连时设 `false`，或按反代层数填数字 / 网段 |
| `PORT` | `15000` | HTTP 端口 |
| `NODE_ENV` | — | 设为 `production` 时会话 Cookie 带 `Secure`（要求 HTTPS 访问） |
| `MYSQL_BIN_DIR` | Windows: `E:\mysql\bin`；其他平台：空（走 `PATH`） | `mysqldump` / `mysql` 所在目录 |
| `AUTO_INIT` | — | 设为 `1` 时启动阶段自动初始化（见第 2 节） |
| `ENV_PERSIST` | `1` | 设 `0` 时初始化只写进程环境，不写 `.env` |
| `INITIALIZED` | — | 初始化完成标志（环境变量模式部署时必须在部署配置里保留 `True`） |
| `SESSION_SECRET` / `CRON_TOKEN` | 自动生成临时值 | 生产必须通过环境变量或 `.env` 注入固定随机值；命中已知占位值会拒绝启动 |
| `PAYPAL_WEBHOOK_ID` | — | 生产支付回调必填 |
| `MCP_ALLOWED_HOSTS` | 空 | `/mcp` Host 白名单（逗号分隔，不带端口/协议） |

> `NODE_ENV=production` 下会话 Cookie 带 `Secure`，如果云主机没有 HTTPS 终结（例如仅内网 HTTP 直连），
> 登录态不会保存 —— 请在前面放 HTTPS 反向代理（Nginx / ALB / Cloudflare），或仅在受信内网临时去掉该设置。

---

## 5. 初始化完成后的验证

```bash
# 首页应返回 200（不再 302 到 /init）
curl -s -o /dev/null -w '%{http_code}\n' http://<host>:15000/

# Init 接口应已关闭（403）
curl -s -o /dev/null -w '%{http_code}\n' http://<host>:15000/api/init/status

# 健康检查（公开端点，返回初始化状态与数据库可达性）
curl -s http://<host>:15000/api/health
```

`GET /api/health` 返回示例：

```json
{
  "status": "ok",
  "installed": true,
  "database": { "reachable": true, "tablesReady": true },
  "uptimeSeconds": 12
}
```

未初始化或数据库不可用时 `status` 为 `degraded`，仍返回 HTTP 200 供负载均衡探活使用；
需要严格 200/503 语义的探针请改用 `installed` 字段或 `/api/init/status` 的 403 判定。

---

## 6. 与本地 `/init` 向导的关系

- 三种方式共用 `lib/cloud-init.js` / `server.js` 的同一套步骤与校验，不存在两套规则漂移。
- `/init` 向导页面在已初始化的站点上仍会 302 到 `/login`，不会重新打开。
- 需要重新初始化时：换一个空库（`DB_NAME` 指向新库或清空后重新走流程），不要往已有管理员的库里再建管理员。
- 初始化完成后请重启一次服务，使 `SESSION_SECRET` 与 `sessionPool` 与落盘配置彻底对齐。
