'use strict';

/**
 * 同步部署包：把源码镜像到 Up/（服务器只跑 Up/ 里的代码）。
 *
 * 为什么需要它：
 *   - Up/ 是纯副本，之前靠手工复制，极易漏文件（本次就漏了 lib/admin-pages.js）；
 *   - 源里删掉的文件（public/admin.html、admin-list.html、ProductManagement.html）
 *     留在 Up/ 里会被服务器直接对外提供 —— 副本必须与源严格一致；
 *   - 部署前需要证据：SHA256 逐文件比对，证明 Up/ 与源一致。
 *
 * 用法：
 *   node scripts/sync-up.js            # 同步 + 校验
 *   node scripts/sync-up.js --check    # 只校验，不写入
 *
 * 注意：本脚本只负责「复制」，质量门禁（lint / test）由调用方在同步前执行。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const TARGET = path.join(ROOT, 'Up');

/** 需要镜像的目录（递归） */
const MIRROR_DIRS = ['db', 'docs', 'lib', 'prisma', 'public', 'routes', 'scripts', 'test'];

/**
 * 不进部署包的目录（相对仓库根）。
 *
 * desktop/ 是本地用的桌面端工具（.NET），服务器上跑不了也不需要 ——
 * 把它的源码与编译产物复制进部署包只会让包体虚涨。
 */
const EXCLUDED_DIRS = ['desktop', 'node_modules', 'Up', '.git'];

/** 需要镜像的单文件 */
const MIRROR_FILES = [
  '.dockerignore',
  '.env.example',
  '.gitignore',
  'activate.md',
  'DEPLOY.md',
  'docker-compose.yml',
  'Dockerfile',
  'package-lock.json',
  'package.json',
  'README.md',
  'server.js'
];

/** Up/ 下不允许出现的文件（部署产物/密钥，绝不能进包） */
const FORBIDDEN_IN_TARGET = ['.env', 'node_modules', '.git'];

/**
 * 列出目录下所有文件的相对路径（POSIX 风格，便于跨平台比较）。
 *
 * @param {string} dir 绝对路径
 * @param {string} base 用于计算相对路径的基准目录
 * @returns {string[]}
 */
function listFiles(dir, base) {
  const out = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (FORBIDDEN_IN_TARGET.includes(entry.name)) continue;
    if (EXCLUDED_DIRS.includes(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listFiles(full, base));
    } else if (entry.isFile()) {
      out.push(path.relative(base, full).split(path.sep).join('/'));
    }
  }
  return out;
}

/**
 * 计算文件 SHA256。
 *
 * @param {string} file 绝对路径
 * @returns {string}
 */
function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function copyFile(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function main() {
  const checkOnly = process.argv.includes('--check');

  if (!fs.existsSync(TARGET)) {
    if (checkOnly) {
      console.error('Up/ 不存在，无法校验');
      process.exit(1);
    }
    fs.mkdirSync(TARGET, { recursive: true });
  }

  const sourceFiles = [];
  for (const dir of MIRROR_DIRS) {
    const abs = path.join(ROOT, dir);
    if (!fs.existsSync(abs)) {
      console.error(`源目录缺失：${dir}`);
      process.exit(1);
    }
    sourceFiles.push(...listFiles(abs, ROOT));
  }
  for (const file of MIRROR_FILES) {
    const abs = path.join(ROOT, file);
    if (!fs.existsSync(abs)) {
      console.error(`源文件缺失：${file}`);
      process.exit(1);
    }
    sourceFiles.push(file.split(path.sep).join('/'));
  }

  const copied = [];
  const unchanged = [];
  for (const rel of sourceFiles) {
    const src = path.join(ROOT, rel);
    const dest = path.join(TARGET, rel);
    const srcHash = sha256(src);
    if (fs.existsSync(dest) && sha256(dest) === srcHash) {
      unchanged.push(rel);
      continue;
    }
    if (!checkOnly) copyFile(src, dest);
    copied.push(rel);
  }

  // 清理 Up/ 里源已经删除的镜像文件（只处理镜像目录内）
  const removed = [];
  if (!checkOnly) {
    const targetFiles = [];
    for (const dir of MIRROR_DIRS) {
      const abs = path.join(TARGET, dir);
      if (fs.existsSync(abs)) targetFiles.push(...listFiles(abs, TARGET));
    }
    const sourceSet = new Set(sourceFiles);
    for (const rel of targetFiles) {
      if (sourceSet.has(rel)) continue;
      fs.unlinkSync(path.join(TARGET, rel));
      removed.push(rel);
    }
  }

  // 校验：Up/ 与源逐文件 SHA256 一致
  const mismatched = [];
  const missing = [];
  for (const rel of sourceFiles) {
    const dest = path.join(TARGET, rel);
    if (!fs.existsSync(dest)) {
      missing.push(rel);
      continue;
    }
    if (sha256(path.join(ROOT, rel)) !== sha256(dest)) mismatched.push(rel);
  }

  console.log(`同步模式：${checkOnly ? '仅校验' : '写入'}`);
  console.log(`源文件总数：${sourceFiles.length}`);
  console.log(`已更新：${copied.length}`);
  console.log(`未变化：${unchanged.length}`);
  console.log(`已删除（源已移除）：${removed.length}`);
  if (removed.length) removed.forEach((f) => console.log(`  - ${f}`));
  console.log(`SHA256 不一致：${mismatched.length}`);
  console.log(`Up/ 中缺失：${missing.length}`);

  if (mismatched.length) mismatched.forEach((f) => console.error(`  ! ${f}`));
  if (missing.length) missing.forEach((f) => console.error(`  ! ${f}`));

  if (mismatched.length || missing.length) {
    console.error('部署包与源码不一致，请重新执行 node scripts/sync-up.js');
    process.exit(1);
  }
  console.log('部署包校验通过：Up/ 与源码逐文件 SHA256 一致。');
}

main();
