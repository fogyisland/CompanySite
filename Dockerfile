# Booming Tech — 云端部署与初始化
#
# 构建：docker build -t booming-www .
# 运行：见 docker-compose.yml 或下方「docker run」示例

FROM node:20-alpine

# 备份/导入用到的 mysql 客户端（mysqldump / mysql）；tini 负责转发信号
RUN apk add --no-cache mysql-client tini

WORKDIR /app

COPY package.json package-lock.json ./
# postinstall 会执行 scripts/update-vendor.js；先把脚本与清单拷进来，
# 并用 SKIP_VENDOR_UPDATE=1 跳过联网下载（vendor 产物已随仓库提交）。
COPY scripts/update-vendor.js ./scripts/
COPY public/vendor/vendor-manifest.json ./public/vendor/
RUN SKIP_VENDOR_UPDATE=1 npm ci --omit=dev --no-audit --no-fund

COPY . .

# 运行时需要可写的目录（挂载卷或由容器层提供）
RUN mkdir -p data logs backups public/uploads/products public/uploads/software

ENV NODE_ENV=production \
    PORT=15000 \
    HOST=0.0.0.0

EXPOSE 15000

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "server.js"]
