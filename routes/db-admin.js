'use strict';

/**
 * 数据库管理路由：连接配置查看/保存、连接测试、目标库信息与校验、
 * 数据复制、导入导出、切换、初始化与迁移（遗留 stub）。
 *
 * 从 server.js 抽出（拆分巨型单体）。sessionStore 由调用方注入，
 * 切换数据库时需要先关闭旧 store。
 *
 * @param {import('express').Express} app
 * @param {{db: object, requireAuth: Function, envFile: object, envConfigService: object, sessionStore: object}} deps
 */

const path = require('path');
const { SettingsPolicyError } = require('../lib/settings-policy');

module.exports = function registerDbAdminRoutes(app, deps) {
  const { db, requireAuth, envFile, envConfigService, sessionStore } = deps;

  // ============ API路由 - 数据库管理 ============
  
  // 获取数据库配置
  app.get('/api/db-config', requireAuth, (req, res) => {
    const config = db.getDbConfig();
    // 返回完整配置（包括密码，供已登录管理员查看）
    // configSource 告诉界面「这份配置到底从哪来」—— .env 是唯一事实来源，
    // 不告诉前端就会让人以为保存到别处去了。
    const envState = envFile.readEnvFile();
    res.json({
      ...config,
      configSource: db.getDbConfigSource(),
      envFile: {
        exists: envState.exists,
        path: envFile.ENV_FILE,
        backupPath: envFile.BACKUP_FILE
      }
    });
  });
  
  // 更新数据库配置 —— 写进 .env
  //
  // .env 是数据库连接参数的唯一事实来源（Init 向导生成的，0600 权限）。
  // 旧逻辑在 source==='env' 时直接 409 拒绝，那是因为当时界面写的是
  // data/db-config.json、会被 env 静默吃掉；现在界面写的就是 .env 本体，
  // 锁只会让管理员改不动。
  app.post('/api/db-config', requireAuth, async (req, res) => {
    try {
      const newConfig = req.body;
      if (!newConfig || typeof newConfig !== 'object' || !newConfig.mysql || typeof newConfig.mysql !== 'object') {
        return res.status(400).json({ error: '数据库配置不完整，请填写主机、用户名和数据库名' });
      }
      const host = typeof newConfig.mysql.host === 'string' ? newConfig.mysql.host.trim() : '';
      const user = typeof newConfig.mysql.user === 'string' ? newConfig.mysql.user.trim() : '';
      const database = typeof newConfig.mysql.database === 'string' ? newConfig.mysql.database.trim() : '';
      if (!host || !user || !database) {
        return res.status(400).json({ error: '数据库配置不完整，请填写主机、用户名和数据库名' });
      }
      const port = Number(newConfig.mysql.port || 3306);
      if (!Number.isInteger(port) || port <= 0 || port > 65535) {
        return res.status(400).json({ error: '端口不合法' });
      }
      newConfig.mysql.host = host;
      newConfig.mysql.user = user;
      newConfig.mysql.database = database;
      newConfig.mysql.port = port;
      newConfig.type = 'mysql';
  
      // 如果密码是 ******，不更新密码
      if (newConfig.mysql.password === '******') {
        const oldConfig = db.getDbConfig();
        newConfig.mysql.password = (oldConfig && oldConfig.mysql && oldConfig.mysql.password) || '';
      }
  
      const saved = envConfigService.saveDbConfigToEnv({ mysql: newConfig.mysql });
      if (!saved.ok) {
        console.error('数据库配置保存失败:', saved.error);
        return res.status(500).json({ error: 'ENV_WRITE_FAILED', message: saved.error });
      }
  
      try {
        // 保存后立刻切换连接池 —— 否则新配置要等重启才生效
        await db.reconnectWithConfig(newConfig.mysql);
      } catch (error) {
        // 新配置连不上 → 回滚 .env 与进程 env，旧连接池原样保留，
        // 不能把站点带挂
        const rolled = envConfigService.rollbackDbConfigToEnv(saved);
        console.error('数据库配置保存失败:', error);
        return res.status(400).json({
          error: 'DB_UNREACHABLE',
          message: '新配置无法连接数据库（已保留原配置）: ' + error.message
            + (rolled.ok ? '' : '；并且 .env 回滚也失败了，请手工检查 ' + envFile.ENV_FILE)
        });
      }
  
      res.json({
        ...db.getDbConfig(),
        configSource: db.getDbConfigSource(),
        envPath: saved.envPath,
        // 连接参数当场生效，但会话密钥与 sessionPool 在启动时绑定 —— 需重启才彻底对齐
        restartRequired: true
      });
    } catch (error) {
      console.error('数据库配置保存失败:', error);
      res.status(500).json({ error: '配置保存失败，详情请查看服务端日志' });
    }
  });
  
  // 获取数据库Schema
  app.get('/api/db-schema', requireAuth, async (req, res) => {
    try {
      const schema = await db.getMySQLSchema();
      res.json({ schema });
    } catch (error) {
      console.error('[db-schema] 读取表结构失败:', error);
      res.status(500).json({ error: '读取数据库结构失败，详情请查看服务端日志' });
    }
  });
  
  // 测试数据库连接
  app.post('/api/db-test', requireAuth, async (req, res) => {
    try {
      const config = req.body;
      if (!config || !config.mysql || typeof config.mysql !== 'object') {
        return res.status(400).json({ success: false, error: '数据库配置不完整' });
      }
      const host = String(config.mysql.host || '').trim();
      const user = String(config.mysql.user || '').trim();
      const database = String(config.mysql.database || '').trim();
      if (!host || !user || !database) {
        return res.status(400).json({ success: false, error: '请填写完整的主机、用户名和数据库名' });
      }
      const port = Number(config.mysql.port || 3306);
      let password = typeof config.mysql.password === 'string' ? config.mysql.password : '';
      // 密码不回显 —— 留空或保持 ****** 表示沿用已保存的密码
      if (!password || password === '******') {
        const stored = db.getDbConfig();
        if (stored && stored.mysql && stored.mysql.password) password = stored.mysql.password;
      }
  
      const mysql = require('mysql2/promise');
      let connection = null;
      try {
        connection = await mysql.createConnection({
          host,
          port,
          user,
          password,
          database,
          connectTimeout: 8000
        });
        await connection.ping();
        const [rows] = await connection.query('SELECT VERSION() AS version, DATABASE() AS db');
        res.json({
          success: true,
          message: '连接成功',
          version: rows && rows[0] ? rows[0].version : null,
          database: rows && rows[0] ? rows[0].db : database
        });
      } finally {
        if (connection) {
          try { await connection.end(); } catch (_) { /* 关闭失败不影响测试结论 */ }
        }
      }
    } catch (error) {
      res.status(400).json({ success: false, error: '连接失败: ' + error.message });
    }
  });
  
  // 获取目标数据库表信息（预览）
  app.post('/api/db-target-info', requireAuth, async (req, res) => {
    const config = req.body;
    try {
      // 修复 I6: 单一连接,循环复用,避免每个表都做 TCP 握手 + auth
      const mysql = require('mysql2/promise');
      let connection = null;
      let tables = [];
      if (config.type === 'mysql') {
        connection = await mysql.createConnection({
          host: config.mysql.host,
          port: config.mysql.port,
          user: config.mysql.user,
          password: config.mysql.password,
          database: config.mysql.database
        });
        const [rows] = await connection.query('SHOW TABLES');
        tables = rows.map(row => Object.values(row)[0]);
      } else {
        tables = db.getAllTables();
      }
  
      const tableInfo = [];
      for (const tableName of tables) {
        let count = 0;
        try {
          if (connection) {
            const [countResult] = await connection.query(`SELECT COUNT(*) as c FROM \`${tableName}\``);
            count = countResult[0].c;
          } else {
            count = await db.getTableCount(tableName);
          }
        } catch (e) {
          count = 0;
        }
        tableInfo.push({ name: tableName, count });
      }
      if (connection) await connection.end();
  
      res.json({ success: true, type: config.type, tables: tableInfo });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  });
  
  // 验证目标数据库数据完整性
  app.post('/api/db-target-verify', requireAuth, async (req, res) => {
    const config = req.body;
    try {
      const results = [];
      const tables = config.type === 'mysql' ? ['admin', 'products', 'settings', 'users', 'orders', 'faqs', 'support_tickets', 'activations', 'installations'] : db.getAllTables();
  
      // 修复 I6: 单一连接,循环复用
      const mysql = require('mysql2/promise');
      let connection = null;
      if (config.type === 'mysql') {
        connection = await mysql.createConnection({
          host: config.mysql.host,
          port: config.mysql.port,
          user: config.mysql.user,
          password: config.mysql.password,
          database: config.mysql.database
        });
      }
  
      for (const table of tables) {
        try {
          let count = 0;
          if (connection) {
            const [countResult] = await connection.query("SELECT COUNT(*) as c FROM ??", [table]);
            count = countResult[0].c;
          } else {
            count = await db.getTableCount(table);
          }
          results.push({ table, count, status: 'ok' });
        } catch (e) {
          results.push({ table, count: 0, status: 'error', error: e.message });
        }
      }
      if (connection) await connection.end();
  
      res.json({ success: true, results });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  });
  
  // 复制数据到目标数据库
  app.post('/api/db-copy', requireAuth, async (req, res) => {
    const config = req.body;
    try {
      if (config.type !== 'mysql') {
        return res.status(400).json({ success: false, error: '目前只支持复制到MySQL' });
      }
  
      // 修复 S4：限制目标 host —— 仅允许复制到当前 DB 主机或 DB_COPY_ALLOWED_HOSTS 环境变量白名单
      const sourceHost = (db.getDbConfig().mysql && db.getDbConfig().mysql.host) || '';
      const allowList = (process.env.DB_COPY_ALLOWED_HOSTS || '').split(',').map(s => s.trim()).filter(Boolean);
      const allowed = allowList.includes(config.mysql.host) || config.mysql.host === sourceHost;
      if (!allowed) {
        writeOperationLog('DB_COPY_BLOCKED', req.session.username, `Blocked host: ${config.mysql.host}`);
        return res.status(403).json({ success: false, error: '目标主机未在白名单（设置 DB_COPY_ALLOWED_HOSTS 或与源 DB 同主机）' });
      }
      if (!Number.isInteger(config.mysql.port) || config.mysql.port < 1 || config.mysql.port > 65535) {
        return res.status(400).json({ success: false, error: '端口必须在 1-65535 之间' });
      }
      if (!/^[a-zA-Z0-9_-]+$/.test(config.mysql.user || '')) {
        return res.status(400).json({ success: false, error: '用户名格式无效' });
      }
      if (!/^[a-zA-Z0-9_-]+$/.test(config.mysql.database || '')) {
        return res.status(400).json({ success: false, error: '数据库名格式无效' });
      }
  
      const mysql = require('mysql2/promise');
      const connection = await mysql.createConnection({
        host: config.mysql.host,
        port: config.mysql.port,
        user: config.mysql.user,
        password: config.mysql.password,
        database: config.mysql.database,
        connectTimeout: 5000  // 5s 连接超时，避免 SSRF 长时间 hang
      });
  
      // 获取当前数据库的所有数据
      const allowedTables = db.getAllTables();
      let totalCopied = 0;
      const details = [];
  
      for (const table of allowedTables) {
        try {
          // 获取源表数据
          const sourceData = await db.query(`SELECT * FROM \`${table}\``);
          if (!sourceData || sourceData.length === 0) {
            details.push({ table: table, count: 0, status: 'ok' });
            continue;
          }
  
          const columns = Object.keys(sourceData[0]);
          const rowCount = sourceData.length;
  
          // 清空目标表
          await connection.query(`DELETE FROM \`${table}\``);
  
          // 插入数据
          for (const row of sourceData) {
            const values = columns.map(c => row[c]);
            const placeholders = columns.map(() => '?').join(', ');
            const escapedCols = columns.map(c => `\`${c}\``).join(', ');
            await connection.query(
              `INSERT INTO \`${table}\` (${escapedCols}) VALUES (${placeholders})`,
              values
            );
            totalCopied++;
          }
          details.push({ table: table, count: rowCount, status: 'ok' });
        } catch (e) {
          console.error(`Error copying table ${table}:`, e.message);
          details.push({ table: table, count: 0, status: 'error', error: e.message });
        }
      }
  
      await connection.end();
      res.json({ success: true, message: `数据复制成功，共复制 ${totalCopied} 条记录`, details: details });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  });
  
  // 获取数据库表信息
  app.get('/api/db-info', requireAuth, async (req, res) => {
    try {
      const dbConfig = db.getDbConfig();
      const tables = db.getAllTables();
      const tableInfo = [];
      for (const table of tables) {
        const count = await db.getTableCount(table);
        tableInfo.push({ name: table, count: count });
      }
      res.json({
        type: dbConfig.type,
        tables: tableInfo
      });
    } catch (error) {
      console.error('[db-target-info] 读取目标库表信息失败:', error);
      res.status(500).json({ error: '读取目标数据库信息失败，详情请查看服务端日志' });
    }
  });
  
  // 验证数据完整性
  app.get('/api/db-verify', requireAuth, async (req, res) => {
    try {
      const results = await db.verifyDataIntegrity();
      res.json(results);
    } catch (error) {
      console.error('[db-verify] 数据完整性校验失败:', error);
      res.status(500).json({ error: '数据完整性校验失败，详情请查看服务端日志' });
    }
  });
  
  // 切换数据库连接
  app.post('/api/db-switch', requireAuth, async (req, res) => {
    try {
      const { type } = req.body;
      const dbConfig = db.getDbConfig();
  
      if (type === 'mysql' && dbConfig.mysql) {
        // 重新初始化MySQL连接
        await db.initMySQL(dbConfig.mysql);
        // 修复 I19: 切换后需要关闭旧 session store 的 pool(否则它仍指向旧 host)
        // 旧连接会随时间被新连接覆盖,但显式关闭更清晰
        if (sessionStore && typeof sessionStore.close === 'function') {
          try { await sessionStore.close(); } catch (_) { /* 旧 store 已断 */ }
        }
        // 警告:db-switch 切换后,session store 用的是旧 pool,所有现有 session 会失效
        // 这通常是 admin 主动行为,可以接受
        res.json({ success: true, message: '已切换到 MySQL' });
      } else {
        res.status(400).json({ error: '无效的数据库类型或MySQL未配置' });
      }
    } catch (error) {
      console.error('[db-switch] 切换数据库失败:', error);
      res.status(500).json({ error: '切换失败，详情请查看服务端日志' });
    }
  });
  
  // 初始化 / 修复数据库表结构
  //
  // 全程幂等，可以随时重复执行：
  //   - 建表用 CREATE TABLE IF NOT EXISTS
  //   - 补列用 ALTER TABLE ... ADD COLUMN，Duplicate column 被吞掉
  //   - 默认数据只在目标表为空时灌入
  //
  // 注意：这里用的是应用自己的连接池（db.createTablesIfNotExist），
  // 而不是请求体里传来的配置 —— 建表必须在「站点真正在用的那个库」上做。
  app.post('/api/db-init', requireAuth, async (req, res) => {
    try {
      await db.createTablesIfNotExist();
      await db.initDefaultData();
      const integrity = await db.verifyDataIntegrity();
      res.json({
        success: true,
        message: '数据库初始化完成',
        configSource: db.getDbConfigSource(),
        tables: integrity.results
      });
    } catch (error) {
      console.error('DB init error:', error);
      res.status(500).json({ success: false, error: '初始化失败: ' + error.message });
    }
  });
  
  // 导出数据（JSON格式）
  app.get('/api/db-export', requireAuth, async (req, res) => {
    const data = {
      products: await db.getAllProducts(),
      settings: await db.getSettings(),
      exportedAt: new Date().toISOString()
    };
    res.json(data);
  });
  
  // 导入数据
  app.post('/api/db-import', requireAuth, async (req, res) => {
    try {
      const data = req.body;
      if (data.products) {
        for (const p of data.products) {
          const existing = await db.getProduct(p.id);
          if (!existing) {
            await db.addProduct(p);
          }
        }
      }
      if (data.settings) {
        await db.updateSettings(data.settings);
      }
      res.json({ success: true });
    } catch (error) {
      // 导入的数据里带了不合法的图片地址（logo / 横条 / 产品配图）时，
      // 规则在 lib/settings-policy.js —— 这属于「数据不合法」，回 400 并说明原因，
      // 别让管理员只看到一句没有线索的「导入失败」。
      if (error instanceof SettingsPolicyError) {
        return res.status(400).json({ error: `导入失败：${error.message}` });
      }
      console.error('[db-import] 导入失败:', error);
      res.status(500).json({ error: '导入失败' });
    }
  });
  
  // 迁移到MySQL — 此端点为遗留 stub,迁移已通过 prisma/diff.js 替代
  app.post('/api/db-migrate', requireAuth, async (req, res) => {
    res.status(501).json({ error: '此端点已弃用,请使用 prisma/diff.js --apply' });
  });
};
