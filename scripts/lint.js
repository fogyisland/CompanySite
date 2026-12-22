'use strict';

/**
 * 无依赖 lint —— 对服务端与前端 JS 逐个跑 `node --check`（语法检查）。
 *
 * 为什么不引入 ESLint：项目没有 ESLint 配置，为一套规则新增上百个依赖
 * 不符合「如无必要，勿增实体」。语法检查能挡住最常见的一类错误
 * （拼错括号、非法语法、误提交的半截文件），且零依赖、跨平台。
 * 需要更细的规则时再按需引入 ESLint，而不是现在就把依赖树撑大。
 *
 * 用法: npm run lint
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');

// 检查范围：服务端入口、lib、脚本、迁移脚本，以及前端 public/js。
// 第三方 vendor 与发布目录 Up/ 不检查（前者不是我们的代码，后者是副本）。
const TARGETS = ['server.js', 'db', 'lib', 'routes', 'scripts', 'prisma', 'public/js'];
const SKIP_DIRS = new Set(['node_modules', 'vendor', 'Up', '.git']);

function collectJsFiles(target, out) {
  const abs = path.join(ROOT, target);
  if (!fs.existsSync(abs)) return;
  const stat = fs.statSync(abs);
  if (stat.isFile()) {
    if (abs.endsWith('.js')) out.push(abs);
    return;
  }
  for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      collectJsFiles(path.relative(ROOT, path.join(abs, entry.name)), out);
    } else if (entry.name.endsWith('.js')) {
      out.push(path.join(abs, entry.name));
    }
  }
}

const files = [];
for (const target of TARGETS) collectJsFiles(target, files);

let failed = 0;
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (result.status !== 0) {
    failed++;
    console.error('✗ ' + path.relative(ROOT, file));
    const detail = (result.stderr || '').trim().split(/\r?\n/).slice(0, 5).join('\n');
    if (detail) console.error(detail);
  }
}

console.log(`lint: checked ${files.length} JS files, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
