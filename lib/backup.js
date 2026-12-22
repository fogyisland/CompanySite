'use strict';

/**
 * 数据库备份 / 恢复的底层操作：mysqldump / mysql 子进程、备份列表、保留策略。
 *
 * 从 server.js 抽出（拆分巨型单体）。所有函数都只依赖 BACKUP_DIR 与
 * 环境变量里的 MySQL 客户端配置，不碰 Express。
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

// 数据库备份常量
const BACKUP_DIR = path.join(__dirname, '..', 'backups');
// Windows 默认沿用旧路径 E:\mysql\bin；Linux / 容器里留空，走 PATH 上的 mysqldump / mysql。
const MYSQL_BIN_DIR = process.env.MYSQL_BIN_DIR !== undefined
  ? process.env.MYSQL_BIN_DIR
  : (process.platform === 'win32' ? 'E:\\mysql\\bin' : '');
const BACKUP_FILENAME_RE = /^(backup|before-restore|_uploaded)-\d{8}-\d{6}\.sql$/;
let isBackupInProgress = false;
let isRestoreInProgress = false;

function resolveMysqlClient(name) {
  const exe = process.platform === 'win32' ? name + '.exe' : name;
  return MYSQL_BIN_DIR ? path.join(MYSQL_BIN_DIR, exe) : exe;
}

// 数据库备份助手函数
const BACKUP_TIMEOUT_MS = 5 * 60 * 1000; // 5 min hard limit prevents hung-process mutex stuck

function runMysqldump(outFile) {
  return new Promise((resolve, reject) => {
    // 修复 S16：使用 --defaults-file 而非 -p 参数，避免密码出现在 tasklist/ps 输出
    // 文件模式 0600（Windows 上等价：仅当前用户可读）并使用后立即删除
    const os = require('os');
    const defaultsFile = path.join(os.tmpdir(), `my-${process.pid}-${Date.now()}.cnf`);
    const defaultsContent = `[mysqldump]\nuser=${process.env.DB_USER}\npassword="${process.env.DB_PASSWORD.replace(/"/g, '\\"')}"\nhost=${process.env.DB_HOST}\n`;
    require('fs').writeFileSync(defaultsFile, defaultsContent, { mode: 0o600 });
    const args = [
      `--defaults-file=${defaultsFile}`,
      '--databases', process.env.DB_NAME,
      '--single-transaction',
      '--routines', '--triggers',
      '--compress',
      '--quick',
      '-r', outFile
    ];
    const proc = spawn(resolveMysqlClient('mysqldump'), args, { windowsHide: true });
    let stderr = '';
    proc.stderr.on('data', d => stderr += d.toString());
    proc.on('error', err => { try { require('fs').unlinkSync(defaultsFile); } catch {} reject(err); });
    const killTimer = setTimeout(() => {
      proc.kill('SIGKILL');
      try { require('fs').unlinkSync(defaultsFile); } catch {}
      reject(new Error(`mysqldump timed out after ${BACKUP_TIMEOUT_MS / 1000}s`));
    }, BACKUP_TIMEOUT_MS);
    proc.on('close', code => {
      clearTimeout(killTimer);
      try { require('fs').unlinkSync(defaultsFile); } catch {}
      if (code === 0) resolve();
      else reject(new Error(stderr.slice(0, 500) || `mysqldump exit ${code}`));
    });
  });
}

function runMysqlImport(sqlFile) {
  return new Promise((resolve, reject) => {
    // 修复 S16 同源问题：mysql.exe 的密码也用 --defaults-file 而非 -p 参数
    const os = require('os');
    const defaultsFile = path.join(os.tmpdir(), `my-${process.pid}-${Date.now()}.cnf`);
    const defaultsContent = `[mysql]\nuser=${process.env.DB_USER}\npassword="${process.env.DB_PASSWORD.replace(/"/g, '\\"')}"\nhost=${process.env.DB_HOST}\n`;
    require('fs').writeFileSync(defaultsFile, defaultsContent, { mode: 0o600 });
    const args = [
      `--defaults-file=${defaultsFile}`,
      '--compress',
      process.env.DB_NAME
    ];
    const proc = spawn(resolveMysqlClient('mysql'), args, { windowsHide: true });
    const cleanup = () => { try { require('fs').unlinkSync(defaultsFile); } catch {} };
    proc.on('error', err => { cleanup(); reject(err); });
    const stdin = fs.createReadStream(sqlFile);
    stdin.pipe(proc.stdin);
    let stderr = '';
    proc.stderr.on('data', d => stderr += d.toString());
    const killTimer = setTimeout(() => {
      proc.kill('SIGKILL');
      cleanup();
      reject(new Error(`mysql import timed out after ${BACKUP_TIMEOUT_MS / 1000}s`));
    }, BACKUP_TIMEOUT_MS);
    proc.on('close', code => {
      clearTimeout(killTimer);
      cleanup();
      if (code === 0) resolve();
      else reject(new Error(stderr.slice(0, 500) || `mysql exit ${code}`));
    });
  });
}

async function getBackupList() {
  await fs.promises.mkdir(BACKUP_DIR, { recursive: true });
  // Clean up old _uploaded- files (>1h)
  const files = await fs.promises.readdir(BACKUP_DIR);
  const now = Date.now();
  for (const f of files) {
    if (!f.startsWith('_uploaded-')) continue;
    const fp = path.join(BACKUP_DIR, f);
    const stat = await fs.promises.stat(fp);
    if (now - stat.mtimeMs > 3600 * 1000) {
      await fs.promises.unlink(fp).catch(() => {});
    }
  }
  // List backup-* and before-restore-*
  const out = [];
  for (const f of (await fs.promises.readdir(BACKUP_DIR)).sort().reverse()) {
    if (!BACKUP_FILENAME_RE.test(f)) continue;
    if (f.startsWith('_uploaded-')) continue;
    const fp = path.join(BACKUP_DIR, f);
    const stat = await fs.promises.stat(fp);
    out.push({
      filename: f,
      size: stat.size,
      createdAt: stat.mtime.toISOString(),
      kind: f.startsWith('before-restore-') ? 'before-restore' : 'manual'
    });
  }
  return out;
}

async function pruneToLast3() {
  const backups = (await fs.promises.readdir(BACKUP_DIR))
    .filter(f => f.startsWith('backup-') && BACKUP_FILENAME_RE.test(f))
    .map(f => ({ f, mtime: fs.promises.stat(path.join(BACKUP_DIR, f)).then(s => s.mtimeMs) }));
  const resolved = await Promise.all(backups.map(async b => ({ f: b.f, mtime: await b.mtime })));
  resolved.sort((a, b) => b.mtime - a.mtime);
  for (const b of resolved.slice(3)) {
    await fs.promises.unlink(path.join(BACKUP_DIR, b.f)).catch(() => {});
  }
}

module.exports = {
  BACKUP_DIR,
  BACKUP_FILENAME_RE,
  BACKUP_TIMEOUT_MS,
  resolveMysqlClient,
  runMysqldump,
  runMysqlImport,
  getBackupList,
  pruneToLast3
};
