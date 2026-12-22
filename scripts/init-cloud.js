#!/usr/bin/env node
'use strict';

/**
 * 云端 / 无界面一次性初始化脚本。
 *
 * 用法：
 *   DB_HOST=... DB_PORT=3306 DB_USER=... DB_PASSWORD=... DB_NAME=... \
 *   ADMIN_USERNAME=admin ADMIN_PASSWORD=... ADMIN_EMAIL=... \
 *   SITE_NAME="博铭科技" npm run init:cloud
 *
 * 只读文件系统（容器）可加 ENV_PERSIST=0，不写 .env，只写当前进程环境；
 * 此时请确保部署环境变量里设置 INITIALIZED=True，否则重启后会被判成未初始化。
 *
 * 所有步骤幂等：中途失败修正配置后可直接重跑。
 */

require('dotenv').config({ quiet: true });
const db = require('../db');
const { resolveCloudInitConfig, runCloudInit } = require('../lib/cloud-init');

function printHelp() {
  console.log([
    '用法：npm run init:cloud',
    '',
    '通过环境变量提供初始化参数：',
    '  DB_HOST             MySQL 主机（必填）',
    '  DB_PORT             MySQL 端口（默认 3306）',
    '  DB_USER             MySQL 用户（必填）',
    '  DB_PASSWORD         MySQL 密码',
    '  DB_NAME             数据库名（必填；不存在会自动创建）',
    '  ADMIN_USERNAME      首个管理员用户名（必填，3~32 位）',
    '  ADMIN_PASSWORD      管理员密码（必填，至少 8 位且含字母和数字）',
    '  ADMIN_EMAIL         管理员邮箱（可选）',
    '  SITE_NAME           站点名称（可选）',
    '  SITE_LOGO           Logo 地址（可选，仅接受 /uploads/logo.<ext>）',
    '  ENV_PERSIST=0       不写 .env，只应用到当前进程（容器只读文件系统用）',
    '',
    '示例：',
    '  DB_HOST=127.0.0.1 DB_USER=booming DB_PASSWORD=secret DB_NAME=booming \\',
    '  ADMIN_USERNAME=admin ADMIN_PASSWORD=Admin12345 npm run init:cloud'
  ].join('\n'));
}

(async () => {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    printHelp();
    process.exit(0);
  }

  const resolved = resolveCloudInitConfig(process.env);
  if (!resolved.ok) {
    console.error('[init-cloud] 配置不完整或格式不正确：');
    for (const item of resolved.errors) {
      console.error(`  - [${item.code}] ${item.message}`);
    }
    console.error('运行 `npm run init:cloud -- --help` 查看环境变量说明。');
    process.exit(1);
  }

  try {
    const result = await runCloudInit(db, Object.assign({}, resolved.config, {
      persistEnv: resolved.persistEnv
    }), { logger: console });
    console.log('[init-cloud] 初始化完成');
    console.log(`  数据库: ${result.database}${result.databaseCreated ? '（新建）' : '（已存在）'}`);
    console.log(`  管理员: ${resolved.config.admin.username}`);
    console.log(`  站点名称: ${resolved.config.site.companyName}`);
    for (const step of result.steps) {
      console.log(`  ✓ ${step.label}`);
    }
    if (!resolved.persistEnv) {
      console.log('  注意: 当前为环境变量模式（ENV_PERSIST=0），未写入 .env。');
      console.log('        请在部署环境变量中设置 INITIALIZED=True 后重启服务，否则重启后会被判为未初始化。');
    } else {
      console.log('  注意: 请重启服务，使会话密钥与 session 存储池彻底对齐。');
    }
    process.exit(0);
  } catch (error) {
    console.error('[init-cloud] 初始化失败:', error.message);
    if (error.failedStep) console.error(`  卡在步骤: ${error.failedStep}`);
    if (Array.isArray(error.steps) && error.steps.length > 0) {
      for (const step of error.steps) console.error(`  ✓ ${step.label}`);
    }
    process.exit(1);
  }
})();
