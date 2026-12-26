'use strict';

/**
 * 连接与建表：读取配置、测试连接、建库、建表、灌默认数据、重连。
 *
 * 由 db.js 拆分而来；对外 API 统一由 db/index.js 聚合，调用方无需改动。
 */

const { getPool, setPool, query } = require('./pool');
const { setSystemSetting } = require('./system-settings');

/** 数据库名合法字符集（建库语句拼库名前的白名单）。 */
const DATABASE_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]*$/;

/** MySQL 标识符最长 64 字符 */
const MAX_DATABASE_NAME_LENGTH = 64;

/**
 * 当前生效的数据库连接参数。
 *
 * **唯一事实来源是 .env**（启动时由 dotenv 注入 process.env）。
 * 这里刻意不再回落 data/db-config.json —— 那份文件是旧部署遗留的
 * 明文凭据副本（权限 0644，比 .env 的 0600 差一档），两条并行来源必然漂移：
 * 历史上就出现过「界面保存把它覆盖成空壳 → 重启后连不上库」的故障。
 * 遗留文件由 lib/env-config-service.js 的 migrateLegacyDbConfig() 在启动时
 * 一次性并入 .env 并删除，之后不再被读取。
 *
 * 未配置时各字段留空（host / user / database 为空串），**不**回落到
 * localhost / root / softvault：
 * 「没配」和「配成了默认值」必须能被区分 —— 前者要走 Init 向导，
 * 后者是一个真实存在、指向生产库的连接配置。混为一谈会让站点
 * 在全新部署时悄悄连到一个不该碰的库上。
 */
function getDbConfig() {
  return {
    type: 'mysql',
    mysql: {
      host: process.env.DB_HOST || '',
      port: parseInt(process.env.DB_PORT, 10) || 3306,
      user: process.env.DB_USER || '',
      password: process.env.DB_PASSWORD || '',
      database: process.env.DB_NAME || ''
    }
  };
}

/**
 * 当前生效的数据库配置来自哪里。
 *   'env'    —— .env 里的 DB_HOST 等环境变量（唯一事实来源）
 *   'default'—— 尚未配置，需要走 Init 向导填写
 *
 * 旧的 'file'（data/db-config.json）分支已随并行配置源收口而删除。
 */
function getDbConfigSource() {
  return process.env.DB_HOST ? 'env' : 'default';
}

/**
 * 用一组独立的连接参数测连通性，不碰全局连接池。
 * 供 Init 向导「测试连接」按钮使用 —— 测试失败不能影响正在跑的站点。
 */
async function testMySQLConnection(mysqlConfig) {
  const mysql = require('mysql2/promise');
  let connection = null;
  try {
    connection = await mysql.createConnection({
      host: mysqlConfig.host,
      port: mysqlConfig.port || 3306,
      user: mysqlConfig.user,
      password: mysqlConfig.password || '',
      database: mysqlConfig.database,
      connectTimeout: 8000
    });
    await connection.ping();
    const [rows] = await connection.query('SELECT VERSION() AS version, DATABASE() AS db');
    return {
      success: true,
      version: rows && rows[0] ? rows[0].version : null,
      database: rows && rows[0] ? rows[0].db : mysqlConfig.database
    };
  } finally {
    if (connection) {
      try { await connection.end(); } catch (_) { /* 连接关闭失败不影响测试结论 */ }
    }
  }
}

/**
 * 只连 MySQL **服务器**本身（不指定具体数据库），并列出该账号能看到的库。
 *
 * 为什么需要这个版本：全新初始化时目标库**还不存在**，带库名连接会直接回
 * 「未知数据库」—— 那是预期状态，不是配置错误。Init 向导的「测试连接」
 * 必须走服务器级连接，否则用户还没走到建库那一步就被告知「连不上」，
 * 流程在这里就断了。
 *
 * 不碰全局连接池 —— 测试失败绝不能影响正在跑的站点。
 *
 * @param {object} mysqlConfig
 * @returns {Promise<{success: boolean, version: string|null, server: string|null, databases: string[]}>}
 */
async function testMySQLServerConnection(mysqlConfig) {
  const mysql = require('mysql2/promise');
  let connection = null;
  try {
    connection = await mysql.createConnection({
      host: mysqlConfig.host,
      port: mysqlConfig.port || 3306,
      user: mysqlConfig.user,
      password: mysqlConfig.password || '',
      connectTimeout: 8000
    });
    await connection.ping();
    const [versionRows] = await connection.query('SELECT VERSION() AS version, @@hostname AS server');
    const [databaseRows] = await connection.query('SHOW DATABASES');
    const databases = [];
    for (const row of databaseRows) {
      const name = row && Object.values(row)[0];
      if (typeof name === 'string') databases.push(name);
    }
    return {
      success: true,
      version: versionRows && versionRows[0] ? versionRows[0].version : null,
      server: versionRows && versionRows[0] ? versionRows[0].server : null,
      databases
    };
  } finally {
    if (connection) {
      try { await connection.end(); } catch (_) { /* 连接关闭失败不影响测试结论 */ }
    }
  }
}

/**
 * 库名是否合法（建库前必须先过这一关）。
 * @param {string} name
 * @returns {boolean}
 */
function isValidDatabaseName(name) {
  if (typeof name !== 'string') return false;
  const trimmed = name.trim();
  if (trimmed === '' || trimmed.length > MAX_DATABASE_NAME_LENGTH) return false;
  return DATABASE_NAME_PATTERN.test(trimmed);
}

/**
 * 建库（幂等）—— 全新初始化时目标库往往还不存在。
 *
 * 库名来自用户输入，必须严防 SQL 注入。这里用两道防线：
 *   1. 白名单校验（isValidDatabaseName）：只放行字母、数字、下划线、连字符，
 *      首字符为字母或下划线，长度 ≤ 64。**反引号本身不在白名单里**，
 *      所以标识符引用不可能被打破。
 *   2. 即便如此仍然用反引号包一层 —— 双保险，且不依赖驱动是否导出 escapeId。
 *
 * 不指定 database —— 要连的正是「那个还不存在的库之外」的服务器。
 *
 * @param {object} mysqlConfig 连接参数（其中的 database 字段会被忽略）
 * @param {string} databaseName 要建的库名
 * @returns {Promise<{database: string, existed: boolean}>}
 */
async function createDatabaseIfNotExists(mysqlConfig, databaseName) {
  const name = typeof databaseName === 'string' ? databaseName.trim() : '';
  if (!isValidDatabaseName(name)) {
    const error = new Error(
      '数据库名不合法：只允许字母、数字、下划线与连字符，且必须以字母或下划线开头（不超过 64 字符）'
    );
    error.code = 'INVALID_DB_NAME';
    throw error;
  }

  const mysql = require('mysql2/promise');
  let connection = null;
  try {
    connection = await mysql.createConnection({
      host: mysqlConfig.host,
      port: mysqlConfig.port || 3306,
      user: mysqlConfig.user,
      password: mysqlConfig.password || '',
      connectTimeout: 8000
    });
    await connection.ping();

    const [existingRows] = await connection.query('SHOW DATABASES');
    let existed = false;
    for (const row of existingRows) {
      const candidate = row && Object.values(row)[0];
      if (candidate === name) { existed = true; break; }
    }

    if (!existed) {
      // 反引号包裹 —— 白名单已排除反引号，这里不可能被内容突破
      await connection.query(
        'CREATE DATABASE IF NOT EXISTS `' + name + '` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci'
      );
    }
    return { database: name, existed };
  } finally {
    if (connection) {
      try { await connection.end(); } catch (_) { /* 关闭失败不影响建库结论 */ }
    }
  }
}

/**
 * 统计管理员账号数（is_admin = 1）。
 *
 * 这是「是否已完成初始化」的权威依据之一（另一环是 .env 里的 INITIALIZED 标志）。
 * users 表不存在时会抛 ER_NO_SUCH_TABLE —— 调用方（lib/init.js）据此
 * 判定「未初始化」；其它异常一律往上抛，由调用方 fail-closed 处理。
 */
async function countAdmins() {
  if (!getPool()) {
    // 连接池没建起来（初始化阶段就失败了）—— 属于「连不上」，
    // 上层要靠它区分「数据库坏了」和「查询出错」，不能抛 TypeError。
    const error = new Error('MySQL 连接池尚未初始化');
    error.code = 'POOL_NOT_READY';
    throw error;
  }
  const [rows] = await getPool().query('SELECT COUNT(*) AS c FROM users WHERE is_admin = 1');
  return rows.length ? Number(rows[0].c) : 0;
}

/** 表是否存在。SHOW TABLES LIKE 不需要 information_schema 权限。 */
async function tableExists(tableName) {
  const [rows] = await getPool().query('SHOW TABLES LIKE ?', [tableName]);
  return rows.length > 0;
}

/**
 * 只建立连接池 —— 不建表、不灌种子。
 *
 * 启动期用这个。理由：站点启动时**不做任何初始化**，
 * 「建表 + 灌默认数据 + 建管理员」全部由 /init 向导一次做完。
 * 已经在运行的站点（已初始化）才会走 createTablesIfNotExist() 做 schema 维护 ——
 * 那是升级路径，不是初始化。
 */
async function connectDatabase() {
  const config = getDbConfig();
  if (!config.mysql.host || !config.mysql.user || !config.mysql.database) {
    // 「没配」不是错误 —— 它就是「站点还没装好」的状态。
    // 抛出带明确指引的错误，让调用方降级启动并引导到 /init。
    const error = new Error(
      '未配置数据库连接参数（.env 缺少 DB_HOST / DB_USER / DB_NAME）—— 请打开 /init 完成初始化'
    );
    error.code = 'DB_NOT_CONFIGURED';
    throw error;
  }
  await initMySQL(config.mysql);
  return true;
}

/**
 * 连接 + 建表 + 灌默认数据（幂等）。
 *
 * 只有「已经初始化好的站点」才用得上它 —— 那是 schema 维护 + 补种子。
 * 全新部署由 /init 向导的 complete-install 走同样的三步，
 * 但那三步是在**用户确认过连接参数之后**才执行的。
 */
async function initDatabase() {
  try {
    await connectDatabase();
    await createTablesIfNotExist();
    await initDefaultData();
    console.log('Database initialized (MySQL)');
  } catch (e) {
    console.error('MySQL初始化失败:', e.message);
    throw e;
  }
}

/**
 * 连接池参数的唯一事实来源 —— initMySQL 与 reconnectWithConfig 共用，
 * 避免两份参数漂移（keepalive 之类的调参很容易只改一处）。
 */
function createMysqlPool(mysqlConfig) {
  const mysql = require('mysql2/promise');
  return mysql.createPool({
    host: mysqlConfig.host,
    port: mysqlConfig.port || 3306,
    user: mysqlConfig.user,
    password: mysqlConfig.password,
    database: mysqlConfig.database,
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0,
    // 修复：cron / 长时间 idle 后第一条查询报 ECONNRESET。
    // 启用 TCP keepalive 让中间路由器/防火墙不会因为 idle 杀掉连接，
    // MySQL server 端 wait_timeout 默认 8h，keepalive 间隔 10s 远小于此
    enableKeepAlive: true,
    keepAliveInitialDelay: 10000
  });
}

async function initMySQL(mysqlConfig) {
  setPool(createMysqlPool(mysqlConfig));
  const connection = await getPool().getConnection();
  connection.release();
  console.log('MySQL连接成功');
  return true;
}

/**
 * 用新配置重建连接池 —— 保存数据库配置后立即生效，不必重启服务。
 *
 * 关键：新连接先单独建好并验证能连通，再切换；建不起来就原样保留旧连接池，
 * 不能让一次填错的配置把整个站点带挂。
 */
async function reconnectWithConfig(mysqlConfig) {
  const previousPool = getPool();
  const newPool = createMysqlPool(mysqlConfig);
  try {
    const connection = await newPool.getConnection();
    connection.release();
  } catch (error) {
    try { await newPool.end(); } catch (e) { /* 关闭失败不影响回滚 */ }
    throw error;
  }
  setPool(newPool);
  if (previousPool) {
    // 让在途查询跑完再关旧池，避免把正在执行的请求打断
    const timer = setTimeout(() => {
      previousPool.end().catch(() => {});
    }, 3000);
    if (typeof timer.unref === 'function') timer.unref();
  }
  console.log('数据库连接池已切换到新配置');
  return true;
}

async function createTablesIfNotExist() {
  const queries = [
    `CREATE TABLE IF NOT EXISTS products (
      id INT PRIMARY KEY AUTO_INCREMENT,
      name VARCHAR(255) NOT NULL,
      short_name VARCHAR(100) NOT NULL UNIQUE,
      category VARCHAR(255),
      price REAL NOT NULL,
      pricing_tiers TEXT,
      description TEXT,
      version VARCHAR(100),
      platform VARCHAR(100),
      features TEXT,
      icon VARCHAR(500),
      featured INT DEFAULT 0,
      download_url VARCHAR(500),
      external_link INT DEFAULT 0,
      detail_page VARCHAR(500),
      image VARCHAR(500),
      image_dark_bg INT DEFAULT 0,
      is_shared_code INT DEFAULT 0,
      repo_urls JSON,
      tags JSON,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS settings (
      id INT PRIMARY KEY DEFAULT 1,
      company_name VARCHAR(255),
      logo VARCHAR(500),
      description TEXT,
      banners TEXT,
      ssl_domain VARCHAR(255),
      ssl_cert_path VARCHAR(500),
      ssl_key_path VARCHAR(500),
      ssl_ca_path VARCHAR(500),
      smtp_host VARCHAR(255),
      smtp_port INT DEFAULT 587,
      smtp_user VARCHAR(255),
      smtp_password VARCHAR(255),
      smtp_from VARCHAR(255),
      smtp_secure INT DEFAULT 0,
      wechat_id VARCHAR(255),
      admin_email VARCHAR(255),
      ai_config TEXT,
      carddav_config TEXT,
      mcp_config TEXT,
      site_theme VARCHAR(50) DEFAULT 'minimal',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS login_logs (
      id INT PRIMARY KEY AUTO_INCREMENT,
      username VARCHAR(255),
      ip VARCHAR(100),
      user_agent TEXT,
      status VARCHAR(50),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS operation_logs (
      id INT PRIMARY KEY AUTO_INCREMENT,
      username VARCHAR(255),
      action VARCHAR(255),
      target VARCHAR(500),
      details TEXT,
      ip VARCHAR(100),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS registration_logs (
      id INT PRIMARY KEY AUTO_INCREMENT,
      email VARCHAR(255),
      ip VARCHAR(100),
      user_agent TEXT,
      status VARCHAR(50),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS activation_logs (
      id INT PRIMARY KEY AUTO_INCREMENT,
      mac_address VARCHAR(255),
      software_name VARCHAR(255),
      activation_key VARCHAR(255),
      status VARCHAR(50),
      ip VARCHAR(100),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS telemetry (
      id INT PRIMARY KEY AUTO_INCREMENT,
      device_id VARCHAR(255) NOT NULL,
      app_name VARCHAR(255) NOT NULL,
      app_version VARCHAR(100),
      first_seen TIMESTAMP NULL,
      events TEXT,
      platform VARCHAR(100),
      os_version VARCHAR(100),
      client_ip VARCHAR(100),
      user_agent TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS users (
      id INT PRIMARY KEY AUTO_INCREMENT,
      username VARCHAR(255) NOT NULL UNIQUE,
      password VARCHAR(255) NOT NULL,
      email VARCHAR(255),
      phone VARCHAR(50),
      real_name VARCHAR(255),
      company_name VARCHAR(255),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      is_admin TINYINT(1) NOT NULL DEFAULT 0
    )`,
    `CREATE TABLE IF NOT EXISTS orders (
      id INT PRIMARY KEY AUTO_INCREMENT,
      user_id INT,
      items TEXT,
      total_amount REAL,
      status VARCHAR(50) DEFAULT 'pending',
      verification_code VARCHAR(255),
      activation_codes TEXT,
      order_number VARCHAR(100),
      is_activated INT DEFAULT 0,
      is_archived INT DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      paid_at TIMESTAMP NULL
    )`,
    `CREATE TABLE IF NOT EXISTS order_items (
      id INT PRIMARY KEY AUTO_INCREMENT,
      order_id INT NOT NULL,
      product_id INT NOT NULL,
      product_name VARCHAR(255) NOT NULL,
      product_short_name VARCHAR(100) NOT NULL,
      price REAL NOT NULL,
      quantity INT DEFAULT 1,
      duration_days INT NOT NULL,
      INDEX idx_order_id (order_id),
      INDEX idx_product_short (product_short_name),
      FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS order_item_codes (
      id INT PRIMARY KEY AUTO_INCREMENT,
      order_item_id INT NOT NULL,
      code VARCHAR(64) NOT NULL UNIQUE,
      is_activated INT DEFAULT 0,
      activated_at TIMESTAMP NULL,
      activated_by_user VARCHAR(255),
      activated_by_mac VARCHAR(64),
      INDEX idx_order_item (order_item_id),
      FOREIGN KEY (order_item_id) REFERENCES order_items(id) ON DELETE CASCADE
    )`,
    "CREATE TABLE IF NOT EXISTS user_software_status (\n" +
    "      id INT PRIMARY KEY AUTO_INCREMENT,\n" +
    "      user_name VARCHAR(255) NOT NULL,\n" +
    "      software_short_name VARCHAR(100) NOT NULL,\n" +
    "      first_run TIMESTAMP NULL,\n" +
    "      last_activated_at TIMESTAMP NULL,\n" +
    "      duration INT DEFAULT 0,\n" +
    "      expire_date TIMESTAMP NULL,\n" +
    "      `lock` INT DEFAULT 0,\n" +
    "      last_reminder_at TIMESTAMP NULL,\n" +
    "      reminder_count INT DEFAULT 0,\n" +
    "      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,\n" +
    "      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,\n" +
    "      UNIQUE KEY uk_user_software (user_name, software_short_name)\n" +
    "    )",
    `CREATE TABLE IF NOT EXISTS activations (
      id INT PRIMARY KEY AUTO_INCREMENT,
      user_name VARCHAR(255) NOT NULL,
      organization VARCHAR(255),
      email VARCHAR(255) NOT NULL,
      software_name VARCHAR(255) NOT NULL,
      mac_address VARCHAR(255),
      install_date VARCHAR(100),
      activate_date VARCHAR(100),
      expire_date VARCHAR(100),
      activation_key VARCHAR(255),
      status VARCHAR(50) DEFAULT 'active',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS support_tickets (
      id INT PRIMARY KEY AUTO_INCREMENT,
      subject VARCHAR(500) NOT NULL,
      description TEXT NOT NULL,
      user_name VARCHAR(255) NOT NULL,
      user_email VARCHAR(255) NOT NULL,
      user_phone VARCHAR(50),
      status VARCHAR(50) DEFAULT 'open',
      priority VARCHAR(50) DEFAULT 'normal',
      replies TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS installations (
      id INT PRIMARY KEY AUTO_INCREMENT,
      software_name VARCHAR(255) NOT NULL,
      software_short_name VARCHAR(100),
      software_version VARCHAR(100),
      user_name VARCHAR(255) NOT NULL,
      user_email VARCHAR(255) NOT NULL,
      organization VARCHAR(255),
      mac_address VARCHAR(255),
      install_date TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      expire_date VARCHAR(100),
      status VARCHAR(50) DEFAULT 'active',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS faqs (
      id INT PRIMARY KEY AUTO_INCREMENT,
      question VARCHAR(500) NOT NULL,
      answer TEXT NOT NULL,
      sort_order INT DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS subscribers (
      id INT PRIMARY KEY AUTO_INCREMENT,
      email VARCHAR(255) NOT NULL UNIQUE,
      subscribed INT DEFAULT 1,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    // MCP 令牌（后台「系统设置 → MCP」签发）
    // token_hash 存 sha256 十六进制，明文只在签发那一刻返回一次，库里不留明文。
    `CREATE TABLE IF NOT EXISTS mcp_tokens (
      id INT PRIMARY KEY AUTO_INCREMENT,
      name VARCHAR(100) NOT NULL,
      token_hash CHAR(64) NOT NULL UNIQUE,
      token_prefix VARCHAR(20) NOT NULL,
      scopes VARCHAR(255) NOT NULL DEFAULT 'news:read',
      created_by VARCHAR(100) NOT NULL DEFAULT 'admin',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      expires_at TIMESTAMP NULL,
      last_used_at TIMESTAMP NULL,
      revoked_at TIMESTAMP NULL,
      INDEX idx_mcp_tokens_active (revoked_at, expires_at)
    )`,
    // ============ 以下 5 张表原本靠独立迁移脚本建 ============
    //
    // 那些脚本早被删掉了，建表语句没并进这里 —— 于是**只有上面那批表**是自动建的。
    // 老库（手工建过）是全的，所以问题一直没暴露；一旦走 /init 向导建一个全新的库，
    // 缺表就直接变成 500。已确认的现场：
    //   system_settings —— 后台「主题 / 明暗模式」读写的就是它，缺了 → /api/admin/settings 500
    //   news            —— 公告/公司动态
    //   product_docs    —— 产品文档
    //   product_links   —— 课程型产品的下载链接
    //   device_software_expire —— 设备心跳（per-MAC 一行）
    //
    // DDL 沿用当初迁移脚本与 activate.md / prisma/schema.js 里记录的结构，
    // 避免新库与既有生产库结构漂移。
    `CREATE TABLE IF NOT EXISTS system_settings (
      id INT PRIMARY KEY AUTO_INCREMENT,
      setting_key VARCHAR(100) NOT NULL UNIQUE,
      setting_value TEXT,
      description VARCHAR(500),
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      updated_by VARCHAR(100),
      INDEX idx_setting_key (setting_key)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    `CREATE TABLE IF NOT EXISTS news (
      id INT(11) NOT NULL AUTO_INCREMENT PRIMARY KEY,
      title VARCHAR(255) NOT NULL,
      slug VARCHAR(255) NOT NULL UNIQUE,
      excerpt TEXT,
      content_html MEDIUMTEXT,
      cover_image VARCHAR(500),
      category VARCHAR(50),
      tags JSON,
      is_pinned TINYINT(1) DEFAULT 0,
      status ENUM('draft','published') DEFAULT 'draft',
      view_count INT(11) DEFAULT 0,
      published_at TIMESTAMP NULL,
      sort_order INT(11) DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_status_published (status, published_at),
      INDEX idx_is_pinned (is_pinned)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    // 外键指向 products：产品被删时，配套文档与链接一并清掉。
    // （删除产品的代码不手动清理这两张表，靠的就是这条 ON DELETE CASCADE。）
    `CREATE TABLE IF NOT EXISTS product_docs (
      id INT PRIMARY KEY AUTO_INCREMENT,
      product_id INT NOT NULL,
      title VARCHAR(255) NOT NULL,
      slug VARCHAR(255) NOT NULL,
      content_html MEDIUMTEXT NOT NULL,
      excerpt VARCHAR(500),
      sort_order INT DEFAULT 0,
      status ENUM('draft','published') DEFAULT 'draft',
      author_username VARCHAR(255),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      published_at TIMESTAMP NULL,
      UNIQUE KEY uk_product_slug (product_id, slug),
      INDEX idx_product_status (product_id, status),
      INDEX idx_sort_order (product_id, sort_order),
      FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    `CREATE TABLE IF NOT EXISTS product_links (
      id INT PRIMARY KEY AUTO_INCREMENT,
      product_id INT NOT NULL,
      platform VARCHAR(50) NOT NULL,
      url VARCHAR(500) NOT NULL,
      sort_order INT DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_product (product_id),
      FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    // 心跳表：一个 (software_name, mac_address) 一行。
    // 只被 /api/heartbeat 更新（不新建行），行由安装/激活侧写进来。
    `CREATE TABLE IF NOT EXISTS device_software_expire (
      id INT PRIMARY KEY AUTO_INCREMENT,
      software_name VARCHAR(255) NOT NULL,
      software_short_name VARCHAR(100),
      mac_address VARCHAR(255) NOT NULL,
      is_installed TINYINT(1) DEFAULT 0,
      is_activated TINYINT(1) DEFAULT 0,
      install_date TIMESTAMP NULL,
      register_date TIMESTAMP NULL,
      activate_date TIMESTAMP NULL,
      last_activate_date TIMESTAMP NULL,
      activation_duration INT DEFAULT 0,
      expire_date VARCHAR(100) NOT NULL,
      activation_key VARCHAR(255),
      user_email VARCHAR(255),
      user_name VARCHAR(255),
      organization VARCHAR(255),
      status VARCHAR(50) DEFAULT 'active',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      last_heartbeat_at TIMESTAMP NULL,
      UNIQUE KEY uniq_software_mac (software_name, mac_address),
      INDEX idx_mac_address (mac_address),
      INDEX idx_expire_date (expire_date)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    // ============ 分类 / 标签：受控词表（2026-12-26）============
    //
    // categories.name 与 products.category / news.category 的取值对应 ——
    // 注意是**按显示名引用**，不是外键：前台页面直接读 products.category /
    // news.category 展示与筛选，改成外键会连带改前台，收益不抵风险。
    // slug 是稳定标识（唯一），改名由 routes/content-admin.js 同步更新引用。
    `CREATE TABLE IF NOT EXISTS categories (
      id INT PRIMARY KEY AUTO_INCREMENT,
      name VARCHAR(100) NOT NULL,
      slug VARCHAR(100) NOT NULL,
      type ENUM('products','news','both') DEFAULT 'both',
      sort_order INT DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uk_categories_slug (slug),
      INDEX idx_categories_type_sort (type, sort_order)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    // tags：全局唯一的标签词表。products.tags / news.tags 存的是**这里的 slug**
    // （不是 name），JSON 数组形态。
    `CREATE TABLE IF NOT EXISTS tags (
      id INT PRIMARY KEY AUTO_INCREMENT,
      name VARCHAR(60) NOT NULL,
      slug VARCHAR(60) NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uk_tags_slug (slug)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
  ];

  for (const sql of queries) {
    await getPool().query(sql);
  }

  // ALTER statements for users (Task 1)
  //
  // is_admin 是「是否已完成初始化」的权威依据之一（countAdmins() 查 users.is_admin），
  // 必须在这里补齐：老库可能建表时没有这一列，而新库走上面的 CREATE TABLE。
  // 少了它，countAdmins() 抛 ER_BAD_FIELD_ERROR → 状态判定变成「无法判定」
  // → Init 闸门 fail-closed → 全新初始化永远建不出第一个管理员。
  const userAlterStatements = [
    "ALTER TABLE users ADD COLUMN email_verified INT DEFAULT 0",
    "ALTER TABLE users ADD COLUMN email_verify_token VARCHAR(128)",
    "ALTER TABLE users ADD COLUMN email_verify_expires_at TIMESTAMP NULL",
    "ALTER TABLE users ADD COLUMN is_admin TINYINT(1) NOT NULL DEFAULT 0"
  ];
  for (const sql of userAlterStatements) {
    try {
      await getPool().query(sql);
    } catch (e) {
      if (!e.message.includes('Duplicate column')) throw e;
    }
  }

  // email 现在是登录标识，必须唯一：否则「按邮箱登录」会在同邮箱多账号时
  // 命中任意一个（账号混淆 / 越权风险）。
  // 存量空邮箱先归一化成 NULL（MySQL 唯一索引允许多个 NULL），再补唯一索引。
  try {
    await getPool().query("UPDATE users SET email = NULL WHERE email = ''");
    await getPool().query('ALTER TABLE users ADD UNIQUE KEY uk_users_email (email)');
  } catch (e) {
    if (!e.message.includes('Duplicate key name')) {
      if (e.message.includes('Duplicate entry')) {
        // 已有重复邮箱：不能自动删账号，留给管理员处理，但别让站点起不来。
        console.warn('[db] users.email 存在重复值，唯一索引未建立，请人工处理后重启:', e.message);
      } else {
        throw e;
      }
    }
  }

  // ALTER statements for orders (Task 5)
  const orderAlterStatements = [
    "ALTER TABLE orders ADD COLUMN payment_method VARCHAR(50)",
    "ALTER TABLE orders ADD COLUMN paypal_order_id VARCHAR(255)"
  ];
  for (const sql of orderAlterStatements) {
    try {
      await getPool().query(sql);
    } catch (e) {
      if (!e.message.includes('Duplicate column')) throw e;
    }
  }

  // ALTER statements for products (open-source repo URLs + shared-code flag + 课程型 + 上架状态)
  // status：草稿/上架开关。1 = 已上架，0 = 草稿（前台不可见）。
  // 幂等：列已存在时报 Duplicate column，被下面的 catch 吞掉。
  const productAlterStatements = [
    "ALTER TABLE products ADD COLUMN repo_urls JSON",
    "ALTER TABLE products ADD COLUMN is_shared_code INT DEFAULT 0",
    "ALTER TABLE products ADD COLUMN is_course INT DEFAULT 0",
    "ALTER TABLE products ADD COLUMN status TINYINT(1) NOT NULL DEFAULT 1",
    // 标签列（2026-12-26）：JSON 数组，元素是 tags 表的 slug。
    "ALTER TABLE products ADD COLUMN tags JSON"
  ];
  for (const sql of productAlterStatements) {
    try {
      await getPool().query(sql);
    } catch (e) {
      if (!e.message.includes('Duplicate column')) throw e;
    }
  }

  // ALTER statements for news (2026-12-26：标签列)
  const newsAlterStatements = [
    "ALTER TABLE news ADD COLUMN tags JSON"
  ];
  for (const sql of newsAlterStatements) {
    try {
      await getPool().query(sql);
    } catch (e) {
      if (!e.message.includes('Duplicate column')) throw e;
    }
  }

  // ALTER statements for settings (MCP 运行时配置：启用开关 + Host 白名单)
  const settingsAlterStatements = [
    "ALTER TABLE settings ADD COLUMN mcp_config TEXT"
  ];
  for (const sql of settingsAlterStatements) {
    try {
      await getPool().query(sql);
    } catch (e) {
      if (!e.message.includes('Duplicate column')) throw e;
    }
  }
}

async function initDefaultData() {
  const [settingsRows] = await getPool().query('SELECT COUNT(*) as c FROM settings');
  if (settingsRows[0].c === 0) {
    await getPool().query("INSERT INTO settings (id, company_name, description) VALUES (1, '博铭科技', '专业软件商城')");
  }

  const [faqRows] = await getPool().query('SELECT COUNT(*) as c FROM faqs');
  if (faqRows[0].c === 0) {
    const defaultFaqs = [
      ['如何购买软件？', '选择您需要的产品，点击"立即购买"按钮。在结算页面完成支付后，您将收到下载链接和授权密钥。'],
      ['购买后如何获取软件？', '支付成功后，系统会自动显示下载链接。同时，我们会将下载链接和授权密钥发送到您的注册邮箱。'],
      ['软件支持哪些操作系统？', '我们的软件支持Windows、Mac和Linux系统。具体支持情况请查看产品详情页的"平台"信息。'],
      ['可以申请退款吗？', '我们提供30天退款保障。如需退款，请在购买后30天内联系我们的客服团队，提供您的订单信息。'],
      ['如何获得软件更新？', '在同一版本周期内，您可以免费获得所有更新。下载新版软件后，使用您的授权密钥即可激活。']
    ];
    for (let i = 0; i < defaultFaqs.length; i++) {
      await getPool().query("INSERT INTO faqs (question, answer, sort_order) VALUES (?, ?, ?)", defaultFaqs[i].concat([i]));
    }
  }

  // 系统设置（key/value）的默认行 —— 后台「主题 / 明暗模式」就存在这儿。
  //
  // 这两行必须有：setSystemSetting 写的是 `WHERE setting_key = ?`，
  // 行不存在时 UPDATE 命中 0 行 → 接口回「成功」，主题其实一点没存。
  // 幂等：已存在的行原样保留，不覆盖用户改过的值。
  try {
    await getPool().query(
      `INSERT INTO system_settings (setting_key, setting_value, description) VALUES
        ('admin_theme', 'b', '后台界面主题：b / c / d'),
        ('admin_dark_mode', '0', '后台界面明暗模式：0 浅色 / 1 深色')
       ON DUPLICATE KEY UPDATE setting_key = setting_key`
    );
  } catch (e) {
    // 播种失败不该拖垮启动 —— 表在、默认值没有，最坏结果是主题改动不落库，
    // 记一条日志，等下次 initDefaultData 再补。
    console.error('[db] 初始化 system_settings 默认值失败:', e.message);
  }
}

module.exports = {
  initDatabase,
  connectDatabase,
  initMySQL,
  createTablesIfNotExist,
  initDefaultData,
  getDbConfig,
  getDbConfigSource,
  reconnectWithConfig,
  testMySQLConnection,
  testMySQLServerConnection,
  createDatabaseIfNotExists,
  isValidDatabaseName,
  countAdmins,
  tableExists
};
