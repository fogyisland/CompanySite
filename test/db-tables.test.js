'use strict';

/**
 * 数据库设置页相关回归测试。
 *
 * 覆盖：
 *   - getAllTables() 与 prisma/schema.js 的表清单严格一致（防止后台「表结构状态」漏表）
 *   - admin-dbsettings.html 在进入页面时自动检查表结构并展示状态徽标
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { getAllTables } = require('../db/stats');
const prismaSchema = require('../prisma/schema');

test('getAllTables 与 prisma/schema.js 的表清单一致', () => {
  const fromSchema = Object.keys(prismaSchema).sort();
  const fromStats = [...getAllTables()].sort();
  assert.deepEqual(fromStats, fromSchema);
});

test('数据库设置页启动时自动加载表结构状态', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'admin-dbsettings.html'), 'utf8');
  assert.match(html, /id="schema-status-badge"/);
  assert.match(html, /loadSchemaStatus\(\);/);
  assert.match(html, /'已初始化'/);
  assert.match(html, /'需要修复'/);
  assert.match(html, /已配置（来自 \.env）/);
});