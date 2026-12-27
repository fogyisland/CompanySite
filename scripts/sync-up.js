'use strict';

/**
 * 生成部署包 Up/：
 *   - Up/Server/      网站端 Release 部署副本（源码逐文件镜像 + SHA256 校验）
 *   - Up/application/ 本地桌面程序（dotnet publish -c Release -r win-x64 --self-contained true 输出，
 *                     目标机器无需安装 .NET 运行时）
 *
 * 为什么需要它：
 *   - Up/ 是纯副本，之前靠手工复制，极易漏文件（本次就漏了 lib/admin-pages.js）；
 *   - 源里删掉的文件（public/admin.html、admin-list.html、ProductManagement.html）
 *     留在 Up/ 里会被服务器直接对外提供 —— 副本必须与源严格一致；
 *   - 桌面端发布产物由 dotnet publish 生成，避免手工拷贝 DLL 漏运行时依赖；
 *   - 部署前需要证据：SHA256 逐文件比对，证明 Up/Server 与源一致。
 *
 * 用法：
 *   node scripts/sync-up.js            # 同步网站端 + 发布桌面端 + 校验
 *   node scripts/sync-up.js --check    # 只校验，不写入/不发布
 *
 * 注意：本脚本只负责「复制/发布」，质量门禁（lint / test）由调用方在同步前执行。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TARGET = path.join(ROOT, 'Up');
const SERVER_TARGET = path.join(TARGET, 'Server');
const APPLICATION_TARGET = path.join(TARGET, 'application');
const DESKTOP_PROJECT = path.join(ROOT, 'desktop', 'SiteManager', 'SiteManager.csproj');

/** 需要镜像到 Up/Server 的目录（递归） */
const MIRROR_DIRS = ['db', 'docs', 'lib', 'prisma', 'public', 'routes', 'scripts', 'test'];

/**
 * 不进部署包的目录（相对仓库根）。
 *
 * desktop/ 是本地桌面端（.NET），有自己的发布路径 Up/application/ ——
 * 不复制源码到 Up/Server，只发布编译后的可执行程序。
 */
const EXCLUDED_DIRS = ['desktop', 'node_modules', 'Up', '.git'];

/** 需要镜像到 Up/Server 的单文件 */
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

/** 旧版平铺布局遗留在 Up/ 根目录的条目（迁移到 Server/ 后清掉） */
const LEGACY_ROOT_ENTRIES = new Set([...MIRROR_DIRS, ...MIRROR_FILES]);

/** 桌面端发布产物中必须存在的文件 */
const REQUIRED_APPLICATION_FILES = [
  'SiteManager.exe',
  'SiteManager.dll',
  'coreclr.dll',
  'PresentationFramework.dll',
  'Editor/editor.html',
  'Editor/editor.css',
  'Editor/editor.js'
];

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

function removeLegacyRootEntries() {
  for (const entry of fs.readdirSync(TARGET)) {
    if (!LEGACY_ROOT_ENTRIES.has(entry)) continue;
    fs.rmSync(path.join(TARGET, entry), { recursive: true, force: true });
  }
}

function collectServerSourceFiles() {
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
  return sourceFiles;
}

function syncServer(checkOnly) {
  if (!fs.existsSync(SERVER_TARGET)) {
    if (checkOnly) {
      console.error('Up/Server/ 不存在，无法校验');
      process.exit(1);
    }
    fs.mkdirSync(SERVER_TARGET, { recursive: true });
  }

  const sourceFiles = collectServerSourceFiles();
  const copied = [];
  const unchanged = [];
  for (const rel of sourceFiles) {
    const src = path.join(ROOT, rel);
    const dest = path.join(SERVER_TARGET, rel);
    const srcHash = sha256(src);
    if (fs.existsSync(dest) && sha256(dest) === srcHash) {
      unchanged.push(rel);
      continue;
    }
    if (!checkOnly) copyFile(src, dest);
    copied.push(rel);
  }

  // 清理 Up/Server/ 里源已经删除的镜像文件（只处理镜像目录内）
  const removed = [];
  if (!checkOnly) {
    const targetFiles = [];
    for (const dir of MIRROR_DIRS) {
      const abs = path.join(SERVER_TARGET, dir);
      if (fs.existsSync(abs)) targetFiles.push(...listFiles(abs, SERVER_TARGET));
    }
    const sourceSet = new Set(sourceFiles);
    for (const rel of targetFiles) {
      if (sourceSet.has(rel)) continue;
      fs.unlinkSync(path.join(SERVER_TARGET, rel));
      removed.push(rel);
    }
  }

  // 校验：Up/Server/ 与源逐文件 SHA256 一致
  const mismatched = [];
  const missing = [];
  for (const rel of sourceFiles) {
    const dest = path.join(SERVER_TARGET, rel);
    if (!fs.existsSync(dest)) {
      missing.push(rel);
      continue;
    }
    if (sha256(path.join(ROOT, rel)) !== sha256(dest)) mismatched.push(rel);
  }

  console.log('【网站端 Up/Server】');
  console.log(`同步模式：${checkOnly ? '仅校验' : '写入'}`);
  console.log(`源文件总数：${sourceFiles.length}`);
  console.log(`已更新：${copied.length}`);
  console.log(`未变化：${unchanged.length}`);
  console.log(`已删除（源已移除）：${removed.length}`);
  if (removed.length) removed.forEach((f) => console.log(`  - ${f}`));
  console.log(`SHA256 不一致：${mismatched.length}`);
  console.log(`Up/Server 中缺失：${missing.length}`);

  if (mismatched.length) mismatched.forEach((f) => console.error(`  ! ${f}`));
  if (missing.length) missing.forEach((f) => console.error(`  ! ${f}`));

  if (mismatched.length || missing.length) {
    console.error('部署包与源码不一致，请重新执行 node scripts/sync-up.js');
    process.exit(1);
  }
  console.log('网站端校验通过：Up/Server 与源码逐文件 SHA256 一致。');
}

function publishApplication(checkOnly) {
  if (!fs.existsSync(DESKTOP_PROJECT)) {
    console.error('桌面端项目缺失：desktop/SiteManager/SiteManager.csproj');
    process.exit(1);
  }

  console.log('【本地应用 Up/application】');
  if (!checkOnly) {
    fs.rmSync(APPLICATION_TARGET, { recursive: true, force: true });
    fs.mkdirSync(APPLICATION_TARGET, { recursive: true });
    const result = spawnSync(
      'dotnet',
      ['publish', DESKTOP_PROJECT, '-c', 'Release', '-r', 'win-x64', '--self-contained', 'true', '-o', APPLICATION_TARGET, '--nologo'],
      { cwd: ROOT, encoding: 'utf8' }
    );
    if (result.error) {
      console.error(`dotnet publish 启动失败：${result.error.message}`);
      process.exit(1);
    }
    if (result.status !== 0) {
      console.error((result.stdout || '').trim().split(/\r?\n/).slice(-12).join('\n'));
      console.error((result.stderr || '').trim().split(/\r?\n/).slice(-12).join('\n'));
      console.error('桌面端发布失败');
      process.exit(1);
    }
  }

  const missing = REQUIRED_APPLICATION_FILES.filter(
    (rel) => !fs.existsSync(path.join(APPLICATION_TARGET, rel))
  );
  if (missing.length) {
    console.error(`Up/application 中缺失：${missing.join(', ')}`);
    process.exit(1);
  }
  const appFiles = listFiles(APPLICATION_TARGET, APPLICATION_TARGET);
  const exeStat = fs.statSync(path.join(APPLICATION_TARGET, 'SiteManager.exe'));
  console.log(`发布模式：${checkOnly ? '仅校验' : 'dotnet publish -c Release -r win-x64 --self-contained true'}`);
  console.log(`文件总数：${appFiles.length}`);
  console.log(`SiteManager.exe 更新时间：${exeStat.mtime.toISOString()}`);
  console.log('本地应用校验通过：Up/application 包含可执行文件、内置运行时与编辑器资源。');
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

  if (!checkOnly) removeLegacyRootEntries();

  syncServer(checkOnly);
  publishApplication(checkOnly);

  console.log('部署包全部校验通过：Up/Server 与 Up/application 均已就绪。');
}

main();