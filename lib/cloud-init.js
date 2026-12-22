'use strict';

/**
 * 云端 / 无界面初始化 —— 与 /init 向导的「complete-install」执行同一套步骤：
 *   测试服务器连接 → 建库 → 写 .env（或仅写进程环境）→ 建表灌默认数据 →
 *   创建首个管理员（幂等）→ 写站点设定 → 写 INITIALIZED=True。
 *
 * 适用场景：
 *   - 命令行一次性初始化（CI/CD、K8s Job、服务器 SSH）：scripts/init-cloud.js
 *   - 容器启动时自动初始化：AUTO_INIT=1 + ADMIN_USERNAME / ADMIN_PASSWORD
 *
 * 所有规则（参数校验、密码强度、站点名称、错误分类）仍走 lib/init-policy.js，
 * 本模块只负责按顺序调用 db / envConfigService，不另写一套判定。
 */

const initPolicy = require('./init-policy');
const envConfigService = require('./env-config-service');
const initService = require('./init');

const INIT_ERROR_MESSAGES = {
  [initPolicy.INIT_ERROR_CODES.ALREADY_INSTALLED]: '站点已完成初始化，Init 接口已关闭',
  [initPolicy.INIT_ERROR_CODES.DB_UNREACHABLE]: '数据库当前不可用（连接失败或账号认证失败），请检查数据库连接配置',
  [initPolicy.INIT_ERROR_CODES.DB_CONFIG_INVALID]: '数据库连接配置不完整，请填写主机、用户名和数据库名',
  [initPolicy.INIT_ERROR_CODES.ADMIN_USERNAME_INVALID]: '用户名需为 3~32 位字母、数字、下划线、点或连字符',
  [initPolicy.INIT_ERROR_CODES.ADMIN_PASSWORD_WEAK]: '密码至少 8 位，且必须同时包含字母和数字',
  [initPolicy.INIT_ERROR_CODES.ADMIN_EMAIL_INVALID]: '邮箱格式无效',
  [initPolicy.INIT_ERROR_CODES.ADMIN_USERNAME_TAKEN]: '用户名或邮箱已被占用',
  [initPolicy.INIT_ERROR_CODES.SITE_NAME_INVALID]: '站点名称不能为空，且不能超过 255 个字符',
  [initPolicy.INIT_ERROR_CODES.SITE_LOGO_INVALID]: 'Logo 地址不合法'
};

function initErrorMessage(code) {
  return INIT_ERROR_MESSAGES[code] || 'Init 流程出错';
}

class CloudInitError extends Error {
  constructor(status, code, message, failedStep, steps) {
    super(message);
    this.name = 'CloudInitError';
    this.status = status || 500;
    this.code = code || 'CLOUD_INIT_FAILED';
    this.failedStep = failedStep || null;
    this.steps = Array.isArray(steps) ? steps : [];
  }
}

/**
 * 是否允许把配置写回 .env 文件。
 *   ENV_PERSIST=0 或 SKIP_ENV_WRITE=1 → 只写当前进程环境（适合只读文件系统的容器 / 纯环境变量部署）。
 *   默认写入 .env（与本地 /init 行为一致）。
 */
function isEnvPersistEnabled(env) {
  const source = env && typeof env === 'object' ? env : process.env;
  if (source.ENV_PERSIST !== undefined) {
    const value = String(source.ENV_PERSIST).trim().toLowerCase();
    return !(value === '0' || value === 'false' || value === 'no' || value === 'off');
  }
  if (source.SKIP_ENV_WRITE !== undefined) {
    const value = String(source.SKIP_ENV_WRITE).trim().toLowerCase();
    return !(value === '1' || value === 'true' || value === 'yes' || value === 'on');
  }
  return true;
}

/**
 * 从环境变量解析云端初始化配置并校验。
 *
 * 必填：DB_HOST / DB_USER / DB_NAME / ADMIN_USERNAME / ADMIN_PASSWORD
 * 可选：DB_PORT（默认 3306）/ DB_PASSWORD / ADMIN_EMAIL / SITE_NAME / SITE_LOGO
 *
 * @returns {{ ok: boolean, config?: object, persistEnv?: boolean, errors?: Array<{code: string, message: string}> }}
 */
function resolveCloudInitConfig(env) {
  const source = env && typeof env === 'object' ? env : process.env;
  const dbInput = {
    type: 'mysql',
    mysql: {
      host: String(source.DB_HOST || '').trim(),
      port: Number(source.DB_PORT || 3306),
      user: String(source.DB_USER || '').trim(),
      password: typeof source.DB_PASSWORD === 'string' ? source.DB_PASSWORD : '',
      database: String(source.DB_NAME || '').trim()
    }
  };
  const adminInput = {
    username: String(source.ADMIN_USERNAME || '').trim(),
    password: typeof source.ADMIN_PASSWORD === 'string' ? source.ADMIN_PASSWORD : '',
    email: String(source.ADMIN_EMAIL || '').trim()
  };
  const siteInput = {
    companyName: String(source.SITE_NAME || '').trim(),
    logo: String(source.SITE_LOGO || '').trim()
  };

  const errors = [];
  const dbValidated = initPolicy.validateDbConfig(dbInput);
  if (dbValidated.error) {
    errors.push({ code: dbValidated.error, message: initErrorMessage(dbValidated.error) });
  }
  const adminValidated = initPolicy.validateAdminInput(adminInput);
  if (adminValidated.error) {
    errors.push({ code: adminValidated.error, message: initErrorMessage(adminValidated.error) });
  }
  const siteValidated = initPolicy.validateSiteSettings(siteInput);
  if (siteValidated.error) {
    errors.push({ code: siteValidated.error, message: initErrorMessage(siteValidated.error) });
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    persistEnv: isEnvPersistEnabled(source),
    config: {
      db: dbValidated.config,
      admin: adminValidated.admin,
      site: siteValidated.site
    }
  };
}

/**
 * 执行一次完整的云端初始化。
 *
 * @param {object} db db.js 模块
 * @param {{ db: object, admin: object, site: object, persistEnv?: boolean }} rawConfig
 *        与 complete-install 请求体同构；persistEnv=false 时不写 .env，仅应用进程环境
 * @param {{ logger?: object }} [options]
 * @returns {Promise<object>} 与 POST /api/init/complete-install 成功响应同构
 */
async function runCloudInit(db, rawConfig, options) {
  const logger = options && options.logger ? options.logger : console;
  const body = rawConfig && typeof rawConfig === 'object' ? rawConfig : {};
  const persistEnv = body.persistEnv !== false;

  const dbValidated = initPolicy.validateDbConfig(body.db);
  if (dbValidated.error) {
    throw new CloudInitError(400, dbValidated.error, initErrorMessage(dbValidated.error), null, []);
  }
  const adminValidated = initPolicy.validateAdminInput(body.admin);
  if (adminValidated.error) {
    throw new CloudInitError(400, adminValidated.error, initErrorMessage(adminValidated.error), null, []);
  }
  const siteValidated = initPolicy.validateSiteSettings(body.site);
  if (siteValidated.error) {
    throw new CloudInitError(400, siteValidated.error, initErrorMessage(siteValidated.error), null, []);
  }

  const mysqlConfig = dbValidated.config.mysql;
  if (!mysqlConfig.password) {
    const stored = typeof db.getDbConfig === 'function' ? db.getDbConfig() : null;
    if (stored && stored.mysql && stored.mysql.password) {
      mysqlConfig.password = stored.mysql.password;
    }
  }
  const { username, password, email } = adminValidated.admin;
  const site = siteValidated.site;

  const steps = [];
  const fail = (status, code, message, stepKey) => {
    throw new CloudInitError(status, code, message, stepKey, steps);
  };

  // ① 服务器级连通性
  let serverInfo = null;
  try {
    serverInfo = await db.testMySQLServerConnection(mysqlConfig);
    steps.push({ key: 'connect', label: '测试数据库服务器连接' });
  } catch (error) {
    return fail(400, initPolicy.INIT_ERROR_CODES.DB_UNREACHABLE,
      '无法连接数据库服务器: ' + error.message, 'connect');
  }

  // ② 建库（幂等）
  let databaseExisted = false;
  try {
    const created = await db.createDatabaseIfNotExists(mysqlConfig, mysqlConfig.database);
    databaseExisted = created.existed;
    steps.push({ key: 'create-db', label: '创建数据库' + (databaseExisted ? '（已存在，跳过）' : '') });
  } catch (error) {
    logger.error('[cloud-init] 创建数据库失败:', error.message);
    return fail(400, 'INIT_CREATE_DB_FAILED',
      '创建数据库失败: ' + error.message
        + '（若提示权限不足，请用管理员账号在 MySQL 上执行 CREATE DATABASE 并把权限授予该账号）',
      'create-db');
  }

  // ③ 写配置（.env 或仅进程环境）
  const saved = envConfigService.saveDbConfigToEnv({ mysql: mysqlConfig, persistEnv });
  if (!saved.ok) {
    logger.error('[cloud-init] 写入配置失败:', saved.error);
    return fail(500, 'ENV_WRITE_FAILED', saved.error, 'write-env');
  }
  steps.push({
    key: 'write-env',
    label: saved.persisted === false ? '应用数据库连接参数（环境变量模式，不写 .env）' : '写入 .env 数据库连接参数'
  });

  // ④ 切换连接池 + 建表 + 灌默认数据
  try {
    await db.reconnectWithConfig(mysqlConfig);
    await db.createTablesIfNotExist();
    await db.initDefaultData();
    steps.push({ key: 'create-tables', label: '建立数据表并灌入默认数据' });
  } catch (error) {
    if (initPolicy.isConnectionError(error) || initPolicy.isAuthError(error)) {
      const rolled = envConfigService.rollbackDbConfigToEnv(saved);
      logger.error('[cloud-init] 切换数据库连接失败，已回滚:', error.message);
      return fail(400, initPolicy.INIT_ERROR_CODES.DB_UNREACHABLE,
        '无法连接新数据库（已保留原配置）: ' + error.message
          + (rolled.ok ? '' : '；并且配置回滚也失败了，请手工检查'),
        'create-tables');
    }
    logger.error('[cloud-init] 初始化表结构失败:', error.message);
    return fail(400, 'INIT_INIT_FAILED',
      '初始化表结构失败（连接参数已写入，修正后可直接重试）: ' + error.message,
      'create-tables');
  }

  // ⑤ 创建首个管理员（幂等）
  try {
    const existingUser = await db.getUserByUsername(username);
    if (existingUser) {
      if (!existingUser.isAdmin) {
        return fail(409, initPolicy.INIT_ERROR_CODES.ADMIN_USERNAME_TAKEN,
          '用户名已被占用，请换一个', 'create-admin');
      }
      logger.log('[cloud-init] 该用户名已是管理员账号，跳过创建（幂等重跑）');
      steps.push({ key: 'create-admin', label: '管理员账号已存在，跳过创建' });
    } else {
      const adminCount = await db.countAdmins();
      if (adminCount > 0) {
        return fail(409, initPolicy.INIT_ERROR_CODES.ADMIN_USERNAME_TAKEN,
          '站点里已经有管理员账号了，不能再新建管理员。请填现有管理员用户名，或直接在环境/.env 里补 INITIALIZED=True。',
          'create-admin');
      }
      if (email && await db.getUserByEmail(email)) {
        return fail(409, initPolicy.INIT_ERROR_CODES.ADMIN_USERNAME_TAKEN,
          '邮箱已被注册，请换一个', 'create-admin');
      }
      await db.addUser({
        username,
        password,
        email,
        phone: '',
        realName: '系统管理员',
        company: '',
        isAdmin: true,
        emailVerified: 1
      });
      steps.push({ key: 'create-admin', label: '创建管理员账号' });
    }
  } catch (error) {
    logger.error('[cloud-init] 创建管理员失败:', error.message);
    return fail(500, 'INIT_ADMIN_FAILED', '创建管理员失败: ' + error.message, 'create-admin');
  }

  // ⑥ 写网站设定
  try {
    const written = await db.updateSettings({ companyName: site.companyName, logo: site.logo });
    if (!written || written.companyName !== site.companyName) {
      throw new Error('写入后读回的站点名称与写入值不一致');
    }
    steps.push({ key: 'site-settings', label: '写入网站设定（名称与 Logo）' });
  } catch (error) {
    logger.error('[cloud-init] 写入网站设定失败:', error.message);
    return fail(500, 'INIT_SITE_SETTINGS_FAILED',
      '写入网站设定失败: ' + error.message + '（管理员已创建，修正后可直接重试）',
      'site-settings');
  }

  // ⑦ 写 INITIALIZED=True
  const flagged = envConfigService.saveDbConfigToEnv({ mysql: mysqlConfig, initialized: true, persistEnv });
  if (!flagged.ok) {
    logger.error('[cloud-init] 写入 INITIALIZED 标志失败:', flagged.error);
    return fail(500, 'ENV_WRITE_FAILED',
      '管理员已创建，但写入 INITIALIZED 标志失败: ' + flagged.error
        + '。请在 .env 或部署环境变量里设置 INITIALIZED=True 后重启服务。',
      'write-flag');
  }
  steps.push({
    key: 'write-flag',
    label: flagged.persisted === false ? '写入 INITIALIZED 完成标志（进程环境）' : '写入 INITIALIZED 完成标志'
  });

  // ⑧ 状态缓存失效
  if (typeof initService.invalidateState === 'function') {
    initService.invalidateState();
  }

  return {
    success: true,
    message: '初始化完成',
    database: mysqlConfig.database,
    databaseCreated: !databaseExisted,
    serverVersion: serverInfo ? serverInfo.version : null,
    restartRequired: true,
    persistedEnv: flagged.persisted !== false,
    steps
  };
}

module.exports = {
  CloudInitError,
  initErrorMessage,
  isEnvPersistEnabled,
  resolveCloudInitConfig,
  runCloudInit
};
