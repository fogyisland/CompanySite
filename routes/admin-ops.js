'use strict';

/**
 * 后台运维路由：后台主题 / 明暗模式、数据库备份的创建/列表/下载/删除/上传/恢复、
 * CardDAV 配置、横幅与 Logo 上传。
 *
 * 从 server.js 抽出（拆分巨型单体）。
 *
 * @param {import('express').Express} app
 * @param {object} deps
 */

const path = require('path');
const fs = require('fs');
const { SettingsPolicyError } = require('../lib/settings-policy');
const { convertUploadsToWebp } = require('../lib/image-webp');

module.exports = function registerAdminOpsRoutes(app, deps) {
  const {
    requireAuth, db, writeOperationLog, uploadLogo, uploadBanner, backupUpload,
    BACKUP_DIR, BACKUP_FILENAME_RE, runMysqldump, runMysqlImport, getBackupList, pruneToLast3,
    multerErrorResponder
  } = deps;
  // ============ Admin Theme System — system_settings ============
  
  // Admin Theme System — system_settings
  app.get('/api/admin/settings', requireAuth, async (req, res) => {
    try {
      const settings = await db.getAllSystemSettings();
      // 顺带上报后端真实监听端口：SSL 页生成 Nginx 配置时
      // proxy_pass 必须指向后端端口（挂在 Nginx 后面时 location.port 是 443，不准）。
      const port = parseInt(process.env.PORT, 10) || 15000;
      res.json({ ...settings, port });
    } catch (e) {
      console.error('GET /api/admin/settings error:', e);
      res.status(500).json({ error: '获取设置失败' });
    }
  });
  
  const ADMIN_SETTINGS_WHITELIST = {
    admin_theme: (v) => ['b', 'c', 'd'].includes(v) ? v : null,
    admin_dark_mode: (v) => ['0', '1'].includes(String(v)) ? String(v) : null
  };
  
  app.put('/api/admin/settings', requireAuth, async (req, res) => {
    try {
      const updates = {};
      const changedKeys = [];
      for (const [key, validator] of Object.entries(ADMIN_SETTINGS_WHITELIST)) {
        if (req.body[key] !== undefined) {
          const validated = validator(req.body[key]);
          if (validated === null) {
            return res.status(400).json({ error: `无效的 ${key} 值` });
          }
          updates[key] = validated;
          changedKeys.push(key);
        }
      }
      if (changedKeys.length === 0) {
        return res.status(400).json({ error: '没有可更新的字段' });
      }
      const username = req.session.userName || req.session.username || 'admin';
      for (const [key, value] of Object.entries(updates)) {
        await db.setSystemSetting(key, value, username);
      }
      writeOperationLog('ADMIN_SETTING_UPDATE', username, `Updated: ${changedKeys.join(', ')}`);
      const settings = await db.getAllSystemSettings();
      res.json({ success: true, settings });
    } catch (e) {
      console.error('PUT /api/admin/settings error:', e);
      res.status(500).json({ error: '更新失败' });
    }
  });
  
  // 数据库备份 - 助手函数 + 路由
  function makeTimestamp() {
    const now = new Date();
    const p = n => String(n).padStart(2, '0');
    return `${now.getFullYear()}${p(now.getMonth()+1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  }
  
  app.post('/api/admin/backup/create', requireAuth, async (req, res) => {
    if (!req.session.isAdmin) return res.status(403).json({ error: 'Admin only' });
    if (isBackupInProgress || isRestoreInProgress) {
      return res.status(409).json({ error: 'Backup or restore already in progress' });
    }
    isBackupInProgress = true;
    try {
      await fs.promises.mkdir(BACKUP_DIR, { recursive: true });
      const filename = `backup-${makeTimestamp()}.sql`;
      const outFile = path.join(BACKUP_DIR, filename);
      await runMysqldump(outFile);
      await pruneToLast3();
      const stat = await fs.promises.stat(outFile);
      res.json({
        filename,
        size: stat.size,
        createdAt: stat.mtime.toISOString(),
        downloadUrl: `/api/admin/backup/download/${filename}`
      });
      writeOperationLog('BACKUP_CREATE', req.session.username, `Created ${filename} (${stat.size} bytes)`);
    } catch (e) {
      writeOperationLog('BACKUP_CREATE_FAILED', req.session.username, e.message);
      res.status(500).json({ error: e.message });
    } finally {
      isBackupInProgress = false;
    }
  });
  
  app.get('/api/admin/backup/list', requireAuth, async (req, res) => {
    if (!req.session.isAdmin) return res.status(403).json({ error: 'Admin only' });
    try {
      const backups = await getBackupList();
      res.json({ backups });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });
  
  app.get('/api/admin/backup/download/:filename', requireAuth, (req, res) => {
    if (!req.session.isAdmin) return res.status(403).json({ error: 'Admin only' });
    const filename = req.params.filename;
    if (!BACKUP_FILENAME_RE.test(filename) || filename.startsWith('_uploaded-')) {
      return res.status(400).json({ error: 'Invalid filename' });
    }
    const fp = path.join(BACKUP_DIR, filename);
    res.setHeader('Content-Type', 'application/sql');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    const stream = fs.createReadStream(fp);
    stream.on('error', err => {
      if (err.code === 'ENOENT') return res.status(404).json({ error: 'Not found' });
      res.status(500).json({ error: err.message });
    });
    stream.pipe(res);
  });
  
  app.delete('/api/admin/backup/:filename', requireAuth, async (req, res) => {
    if (!req.session.isAdmin) return res.status(403).json({ error: 'Admin only' });
    const filename = req.params.filename;
    if (!BACKUP_FILENAME_RE.test(filename)) return res.status(400).json({ error: 'Invalid filename' });
    if (filename.startsWith('before-restore-')) {
      return res.status(400).json({ error: 'Cannot delete before-restore backups via API (manual cleanup only)' });
    }
    if (filename.startsWith('_uploaded-')) {
      return res.status(400).json({ error: 'Cannot delete uploaded files via API' });
    }
    const fp = path.join(BACKUP_DIR, filename);
    try {
      await fs.promises.unlink(fp);
    } catch (err) {
      if (err.code === 'ENOENT') return res.status(404).json({ error: 'Not found' });
      throw err;
    }
    writeOperationLog('BACKUP_DELETE', req.session.username, `Deleted ${filename}`);
    res.json({ deleted: filename });
  });
  
  // Multer error-handling wrapper: maps multer's fileFilter / LIMIT_FILE_SIZE errors
  // to spec-required 400 / 413 instead of Express's default 500.
  const backupUploadHandler = (req, res, next) => {
    backupUpload.single('sqlFile')(req, res, (err) => {
      if (!err) return next();
      multerErrorResponder('100MB')(err, req, res, next);
    });
  };
  
  app.post('/api/admin/backup/upload', requireAuth, backupUploadHandler, async (req, res) => {
    if (!req.session.isAdmin) return res.status(403).json({ error: 'Admin only' });
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    // Rename to _uploaded-YYYYMMDD-HHMMSS.sql
    const filename = `_uploaded-${makeTimestamp()}.sql`;
    const target = path.join(BACKUP_DIR, filename);
    try {
      await fs.promises.rename(req.file.path, target);
      const stat = await fs.promises.stat(target);
      writeOperationLog('BACKUP_UPLOAD', req.session.username, `Uploaded ${filename} (${stat.size} bytes)`);
      res.json({ filename, size: stat.size });
    } catch (e) {
      // Clean up multer's temp file if rename failed (disk full / permission / etc.)
      await fs.promises.unlink(req.file.path).catch(() => {});
      writeOperationLog('BACKUP_UPLOAD_FAILED', req.session.username, e.message);
      res.status(500).json({ error: e.message });
    }
  });
  
  app.post('/api/admin/backup/restore', requireAuth, async (req, res) => {
    if (!req.session.isAdmin) return res.status(403).json({ error: 'Admin only' });
    if (isBackupInProgress || isRestoreInProgress) {
      return res.status(409).json({ error: 'Backup or restore already in progress' });
    }
    const filename = String(req.body?.filename || '');
    if (!BACKUP_FILENAME_RE.test(filename)) {
      return res.status(400).json({ error: 'Invalid filename' });
    }
    const sourceFile = path.join(BACKUP_DIR, filename);
    try {
      await fs.promises.access(sourceFile, fs.constants.R_OK);
    } catch {
      return res.status(404).json({ error: 'File not found' });
    }
    isRestoreInProgress = true;
    try {
      // Always create a before-restore backup first
      const beforeFile = `before-restore-${makeTimestamp()}.sql`;
      const beforePath = path.join(BACKUP_DIR, beforeFile);
      await runMysqldump(beforePath);
      // Then perform the restore
      await runMysqlImport(sourceFile);
      // Cleanup uploaded temp file
      if (filename.startsWith('_uploaded-')) {
        await fs.promises.unlink(sourceFile).catch(() => {});
      }
      res.json({
        restoredFrom: filename,
        beforeRestoreBackup: beforeFile,
        restoredAt: new Date().toISOString()
      });
      writeOperationLog('BACKUP_RESTORE', req.session.username, `Restored from ${filename} (before-restore: ${beforeFile})`);
    } catch (e) {
      writeOperationLog('BACKUP_RESTORE_FAILED', req.session.username, `Source: ${filename}, Error: ${e.message}`);
      res.status(500).json({
        error: e.message,
        note: 'Restore failed. before-restore backup retained for manual rollback.'
      });
    } finally {
      isRestoreInProgress = false;
    }
  });
  
  // 获取 CardDAV 配置（仅管理员）
  //
  // 以前这个端点没有鉴权：servers[].pass 是明文密码，匿名访问者可直接拿到。
  // 本地应用请用下面的 /api/QueryCardDavServerList（只返回名称与地址）。
  app.get('/api/carddav', requireAuth, async (req, res) => {
    try {
      const settings = await db.getSettings();
      // 配置在 settings 表的 carddav_config 列里，读出来叫 carddavConfig ——
      // 之前这里读的是 settings.carddav（永远是 undefined），页面拿到的永远是空配置。
      res.json(settings.carddavConfig || { enabled: false, servers: [] });
    } catch (error) {
      console.error('GET /api/carddav error:', error);
      res.status(500).json({ error: '服务器错误' });
    }
  });
  
  // 查询 CardDAV 服务器列表（供本地应用使用，不包含敏感信息）
  app.get('/api/QueryCardDavServerList', async (req, res) => {
    try {
      const settings = await db.getSettings();
      const carddav = settings.carddavConfig || { enabled: false, servers: [] };
  
      if (!carddav.enabled) {
        return res.json({ success: false, servers: [], message: 'CardDAV未启用' });
      }
  
      // 返回服务器列表（仅名称和地址，不包含用户和密码）
      const servers = (carddav.servers || []).map(s => ({
        name: s.name,
        url: s.url
      }));
  
      res.json({ success: true, servers });
    } catch (error) {
      console.error('GET /api/QueryCardDavServerList error:', error);
      res.status(500).json({ error: '服务器错误' });
    }
  });
  
  // 更新 CardDAV 配置
  app.put('/api/carddav', requireAuth, async (req, res) => {
    try {
      const { enabled, servers } = req.body || {};
      const current = await db.getSettings();
      const currentConfig = current.carddavConfig || { enabled: false, servers: [] };
      const carddav = {
        enabled: enabled !== undefined ? enabled : (currentConfig.enabled || false),
        servers: servers || (currentConfig.servers || [])
      };
      // 写入时用列名 carddavConfig（carddav_config 列）——
      // 之前写的是 carddav，db 层不认这个键，配置被静默丢弃。
      await db.updateSettings({ carddavConfig: carddav });
      res.json(carddav);
    } catch (error) {
      console.error('PUT /api/carddav error:', error);
      res.status(500).json({ error: '保存 CardDAV 配置失败' });
    }
  });
  
  // 上传Logo
  app.post('/api/upload-logo', requireAuth, uploadLogo.single('logo'), multerErrorResponder('2MB'), convertUploadsToWebp(), async (req, res) => {
    if (!req.file) {
      return res.status(400).json({ error: '没有上传文件' });
    }
  
    const logoPath = '/uploads/' + req.file.filename;
    // logoPath 由服务端生成（文件名不含引号等危险字符），正常不会触发校验失败；
    // 万一上传配置被改坏，也应该是 400 而不是 500。
    let settings;
    try {
      settings = await db.updateSettings({ logo: logoPath });
    } catch (error) {
      if (error instanceof SettingsPolicyError) {
        return res.status(400).json({ error: error.message });
      }
      throw error;
    }
    res.json(settings);
  });
  
  // 上传Banner图片
  app.post('/api/upload-banner', requireAuth, uploadBanner.single('banner'), multerErrorResponder('5MB'), convertUploadsToWebp(), (req, res) => {
    if (!req.file) {
      return res.status(400).json({ error: '没有上传文件' });
    }
  
    const bannerPath = '/uploads/' + req.file.filename;
    res.json({
      path: bannerPath,
      filename: req.file.filename,
      format: req.file.mimetype,
      converted: Boolean(req.file.convertedToWebp)
    });
  });
  
  // 添加/更新Banner
  app.post('/api/banners', requireAuth, async (req, res) => {
    const { banners } = req.body;
  
    if (!Array.isArray(banners)) {
      return res.status(400).json({ error: 'Invalid banners data' });
    }
  
    // 横条图片地址过白名单（lib/settings-policy.js）：它会被拼进 CSS url()
    // 与 HTML 属性，不合法时翻译成 400，而不是 500。
    let settings;
    try {
      settings = await db.updateSettings({ banners });
    } catch (error) {
      if (error instanceof SettingsPolicyError) {
        return res.status(400).json({ error: error.message });
      }
      throw error;
    }
    res.json(settings);
  });
  
  // ============ API路由 - 安全设置与日志 ============
  
  // 获取安全配置
};
