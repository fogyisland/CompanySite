'use strict';

/**
 * Init 向导路由：初始化状态、测试/保存数据库配置、建库建表、创建管理员、
 * 完成安装、上传 Logo，以及公开健康检查 /api/health。
 *
 * 从 server.js 抽出（拆分巨型单体）。Init 闸门（requireInitAccess /
 * requireInitConfig）随路由一起搬走，它们只服务这一组端点。
 *
 * @param {import('express').Express} app
 * @param {object} deps
 */

const path = require('path');
const { convertUploadsToWebp } = require('../lib/image-webp');

module.exports = function registerInitRoutes(app, deps) {
  const { db, initPolicy, initService, envFile, envConfigService, uploadLogo, multerErrorResponder } = deps;
  const INIT_ERROR_MESSAGES = {
    [initPolicy.INIT_ERROR_CODES.ALREADY_INSTALLED]: '站点已完成初始化，Init 接口已关闭',
    [initPolicy.INIT_ERROR_CODES.DB_UNREACHABLE]: '数据库当前不可用（连接失败或账号认证失败），请先在第 1 步完成数据库连接配置',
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
  
  /**
   * 闸门拒绝时的文案 —— 把数据库的原始错误附在后面。
   *
   * 「数据库当前不可用」这句提示太笼统：实际操作者要分清的是
   * 「连不上 / 账号认证不过」还是「连上了但判定 SQL 跑不通」，只有原始错误能说明白。
   */
  function initGateMessage(gate) {
    const state = (gate && gate.state) || {};
    let base = initErrorMessage(gate && gate.code);
  
    // 状态是「无法判定」且数据库并不是「不可用」→ 数据库其实是通的，
    // 失败的是那条判定 SQL（例如列缺失、SQL 写错）。
    // 这时让操作者去「第 1 步改连接配置」是带偏的 —— 改配置解决不了 SQL 报错。
    if (gate && gate.code === initPolicy.INIT_ERROR_CODES.DB_UNREACHABLE
      && state.undetermined === true && state.dbUnreachable === false) {
      base = '数据库已连接，但判定初始化状态失败，已暂停 Init 写操作';
    }
  
    const detail = state.error ? state.error : '';
    return detail ? base + '（' + detail + '）' : base;
  }
  
  /**
   * Init 写操作的公共前置 —— 只有「确定未初始化」才放行。
   *
   * 数据库异常时 fail-closed：判定不了就不许写。
   */
  async function requireInitAccess(req, res, next) {
    try {
      const gate = await initService.checkInitWritable(db);
      if (!gate.ok) {
        return res.status(403).json({ error: gate.code, message: initGateMessage(gate) });
      }
      next();
    } catch (error) {
      console.error('[init] Init 闸门异常:', error.message);
      res.status(500).json({ error: 'INIT_GATE_ERROR', message: 'Init 闸门异常: ' + error.message });
    }
  }
  
  /**
   * 「改数据库配置」类操作的前置。
   *
   * 与 requireInitAccess 的区别：数据库连不上时也放行 —— 数据库坏了恰恰是
   * 操作者需要用向导改配置来修的时刻，一刀切 fail-closed 会让向导在唯一该
   * 生效的场景里彻底没用。
   */
  async function requireInitConfig(req, res, next) {
    try {
      const gate = await initService.checkInitConfigWritable(db);
      if (!gate.ok) {
        return res.status(403).json({ error: gate.code, message: initGateMessage(gate) });
      }
      next();
    } catch (error) {
      console.error('[init] 配置闸门异常:', error.message);
      res.status(500).json({ error: 'INIT_GATE_ERROR', message: 'Init 闸门异常: ' + error.message });
    }
  }
  
  /** 对外的数据库配置视图 —— 不回显密码，只告诉界面「有没有配」 */
  function sanitizeDbConfig(config) {
    const mysql = config && config.mysql ? config.mysql : {};
    return {
      type: 'mysql',
      mysql: {
        host: mysql.host || '',
        port: mysql.port || 3306,
        user: mysql.user || '',
        database: mysql.database || '',
        hasPassword: Boolean(mysql.password)
      }
    };
  }
  
  /** 组装给界面的安装状态 */
  async function buildInitPayload(state) {
    const schema = await initService.describeSchema(db);
    const envState = envFile.readEnvFile();
    return {
      installed: state.installed,
      // .env 里 INITIALIZED 标志的状态 —— 与 adminCount 一起构成判定链，
      // 界面要能分别显示，否则运维看到「未初始化」却不知道该补哪一头
      initializedFlag: state.initializedFlag === true,
      dbReachable: state.dbReachable,
      undetermined: state.undetermined,
      dbUnreachable: state.dbUnreachable === true,
      adminCount: state.adminCount,
      tablesReady: schema.tablesReady,
      missingTables: schema.missingTables,
      requiredTables: schema.requiredTables,
      configSource: db.getDbConfigSource(),
      dbConfig: sanitizeDbConfig(db.getDbConfig()),
      // .env 现状 —— 界面据此说明「哪些参数已经定下来了、哪些还要填」
      envFile: {
        exists: envState.exists,
        path: envFile.ENV_FILE,
        // 只列键名，不列值 —— 键名不敏感，值是密钥
        configuredKeys: Object.keys(envState.values).filter((key) => envState.values[key] !== ''),
        error: envState.error
      }
    };
  }
  
  // Init 向导页面
  app.get('/init', async (req, res) => {
    try {
      const state = await initService.getInitState(db, { force: true });
      if (state.installed) {
        return res.redirect(req.session && req.session.isAdmin ? '/admin' : '/login');
      }
    } catch (error) {
      // 状态查不出来时仍然展示向导 —— 由页面的「测试连接」环节兜底
      console.error('[init] 读取安装状态失败:', error.message);
    }
    res.sendFile(path.join(__dirname, '..', 'public', 'init.html'));
  });
  
  // 安装状态（未初始化期间可读；已初始化则一律 403）
  app.get('/api/init/status', requireInitConfig, async (req, res) => {
    try {
      const state = await initService.getInitState(db, { force: true });
      res.json({ success: true, state: await buildInitPayload(state) });
    } catch (error) {
      console.error('[init] 读取状态失败:', error.message);
      res.status(500).json({ error: 'INIT_STATUS_FAILED', message: error.message });
    }
  });
  
  // 测试数据库连接（**服务器级**，不带库名）
  //
  // 用服务器级连接而不是带库名的连接：全新安装时目标库**还不存在**，
  // 带库名连接会直接回「未知数据库」—— 那是预期状态，不是配置错误。
  // 用户还没走到建库那一步就被告知「连不上」，流程就在这里断了。
  app.post('/api/init/test-db', requireInitConfig, async (req, res) => {
    const validated = initPolicy.validateDbConfig(req.body);
    if (validated.error) {
      return res.status(400).json({ error: validated.error, message: initErrorMessage(validated.error) });
    }
    const mysqlConfig = validated.config.mysql;
    if (!mysqlConfig.password) {
      // 界面不回显密码 —— 留空表示沿用已保存的密码
      const stored = db.getDbConfig();
      if (stored && stored.mysql && stored.mysql.password) {
        mysqlConfig.password = stored.mysql.password;
      }
    }
    try {
      const result = await db.testMySQLServerConnection(mysqlConfig);
      res.json({
        success: true,
        message: '数据库服务器连接成功',
        version: result.version,
        server: result.server,
        database: mysqlConfig.database,
        // 库里已经存在 → 第 3 页建库那步会直接跳过（幂等）
        databaseExists: result.databases.indexOf(mysqlConfig.database) !== -1
      });
    } catch (error) {
      res.status(400).json({
        error: initPolicy.INIT_ERROR_CODES.DB_UNREACHABLE,
        message: '连接失败: ' + error.message
      });
    }
  });
  
  // 保存数据库连接配置 —— 写进 .env（.env 是 Init 向导的产物）
  //
  // 这里**没有**「env 已接管就不让改」的锁：向导的目标本来就是 .env。
  // 旧逻辑的 DB_CONFIG_ENV_LOCKED 是为了防止「界面改了不生效」，
  // 现在界面改的就是 .env 本体，锁反而会让向导在修复场景下无路可走。
  app.post('/api/init/save-db-config', requireInitConfig, async (req, res) => {
    const validated = initPolicy.validateDbConfig(req.body);
    if (validated.error) {
      return res.status(400).json({ error: validated.error, message: initErrorMessage(validated.error) });
    }
  
    const mysqlConfig = validated.config.mysql;
    if (!mysqlConfig.password) {
      // 界面不回显密码 —— 留空表示沿用已保存的密码
      const stored = db.getDbConfig();
      if (stored && stored.mysql && stored.mysql.password) {
        mysqlConfig.password = stored.mysql.password;
      }
    }
  
    const saved = envConfigService.saveDbConfigToEnv({ mysql: mysqlConfig });
    if (!saved.ok) {
      console.error('[init] 写入 .env 失败:', saved.error);
      return res.status(500).json({ error: 'ENV_WRITE_FAILED', message: saved.error });
    }
  
    try {
      // 保存后立刻切换连接池 —— 否则下一步「初始化表结构」跑的仍然是旧库
      await db.reconnectWithConfig(mysqlConfig);
    } catch (error) {
      // 新配置连不上 → 回滚 .env 与进程 env，保留旧连接池，不能把站点带挂
      const rolled = envConfigService.rollbackDbConfigToEnv(saved);
      console.error('[init] 保存数据库配置失败:', error.message);
      return res.status(400).json({
        error: initPolicy.INIT_ERROR_CODES.DB_UNREACHABLE,
        message: '保存失败，新配置无法连接数据库（已保留原配置）: ' + error.message
          + (rolled.ok ? '' : '；并且 .env 回滚也失败了，请手工检查 ' + envFile.ENV_FILE)
      });
    }
  
    initService.invalidateState();
    res.json({
      success: true,
      message: '数据库配置已写入 .env 并生效',
      configSource: 'env',
      envPath: saved.envPath,
      // 会话密钥与 sessionPool 在启动时绑定 —— 连接参数当场生效，
      // 但要彻底对齐（含已登录会话）仍需重启。
      restartRequired: true,
      state: await buildInitPayload(await initService.getInitState(db, { force: true }))
    });
  });
  
  // 初始化数据库 —— 建表 + 灌默认数据（全部幂等，可重复执行）
  app.post('/api/init/init-db', requireInitAccess, async (req, res) => {
    try {
      await db.createTablesIfNotExist();
      await db.initDefaultData();
      initService.invalidateState();
      const state = await initService.getInitState(db, { force: true });
      const integrity = await db.verifyDataIntegrity();
      res.json({
        success: true,
        message: '数据库初始化完成',
        state: await buildInitPayload(state),
        tables: integrity.results
      });
    } catch (error) {
      console.error('[init] 初始化数据库失败:', error.message);
      res.status(500).json({ error: 'INIT_INIT_FAILED', message: '初始化失败: ' + error.message });
    }
  });
  
  // 创建首个管理员（分步接口；向导主流程走 complete-install 一次性提交）
  app.post('/api/init/create-admin', requireInitAccess, async (req, res) => {
    const validated = initPolicy.validateAdminInput(req.body);
    if (validated.error) {
      return res.status(400).json({ error: validated.error, message: initErrorMessage(validated.error) });
    }
    const { username, password, email } = validated.admin;
  
    try {
      if (await db.getUserByUsername(username)) {
        return res.status(409).json({
          error: initPolicy.INIT_ERROR_CODES.ADMIN_USERNAME_TAKEN,
          message: '用户名已被占用'
        });
      }
      if (email && await db.getUserByEmail(email)) {
        return res.status(409).json({
          error: initPolicy.INIT_ERROR_CODES.ADMIN_USERNAME_TAKEN,
          message: '邮箱已被注册'
        });
      }
  
      const userId = await db.addUser({
        username,
        password,
        email,
        phone: '',
        realName: '系统管理员',
        company: '',
        isAdmin: true,
        // 管理员是本机安装者本人创建的，不走邮箱验证流程
        emailVerified: 1
      });
  
      // 状态缓存失效 —— 让后续请求重新判定初始化状态
      initService.invalidateState();
      res.json({ success: true, message: '管理员创建成功', userId });
    } catch (error) {
      console.error('[init] 创建管理员失败:', error.message);
      res.status(500).json({ error: 'INIT_ADMIN_FAILED', message: '创建失败: ' + error.message });
    }
  });
  
  /**
   * 一次性完成初始化 —— 建库 → 写 .env → 建表 → 建管理员 → 写网站设定 →
   * 写 INITIALIZED 标志。
   *
   * 为什么做成一个接口而不是分几步：
   *   1. 分步的话，前一步成功、后一步失败，站点就卡在「配置写了但没装完」的
   *      中间态。而初始化状态的判定是双保险（.env 标志 + 管理员账号），
   *      中间态会被判成「未初始化」，闸门重新打开 —— 等于留了一个能被抢先
   *      建管理员接管站点的窗口期。
   *   2. 一次性提交能保证「要么装完，要么只差最后一步」，不产生半成品状态。
   *
   * 中途失败可以重试（幂等）：
   *   - .env 已写但表没建 → countAdmins 抛「表不存在」→ 判定「确定未初始化」
   *     → 闸门放行 → 可以直接重试本接口；
   *   - 管理员已建但 INITIALIZED 标志没写成功 → 重跑时用户名撞上一个已是
   *     管理员的账号会被跳过（幂等），直接把标志补上。
   *
   * 失败时**不回滚 .env**（连不上除外）：连接参数已经填对了，回滚只会让用户
   * 白填一遍。只有「连不上」这种配置本身就是错的场景才回滚 ——
   * 那时候留着它等于让站点下次启动就带着坏配置。
   *
   * 响应里的 steps 是「实际跑完了哪几步」，failedStep 是「卡在哪一步」——
   * 第 4 页的「初始化过程」面板直接照着它渲染，不用让用户猜。
   */
  app.post('/api/init/complete-install', requireInitConfig, async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
  
    const dbValidated = initPolicy.validateDbConfig(body.db);
    if (dbValidated.error) {
      return res.status(400).json({ error: dbValidated.error, message: initErrorMessage(dbValidated.error) });
    }
    const adminValidated = initPolicy.validateAdminInput(body.admin);
    if (adminValidated.error) {
      return res.status(400).json({ error: adminValidated.error, message: initErrorMessage(adminValidated.error) });
    }
    const siteValidated = initPolicy.validateSiteSettings(body.site);
    if (siteValidated.error) {
      return res.status(400).json({ error: siteValidated.error, message: initErrorMessage(siteValidated.error) });
    }
  
    const mysqlConfig = dbValidated.config.mysql;
    if (!mysqlConfig.password) {
      // 界面不回显密码 —— 留空表示沿用已保存的密码
      const stored = db.getDbConfig();
      if (stored && stored.mysql && stored.mysql.password) {
        mysqlConfig.password = stored.mysql.password;
      }
    }
    const { username, password, email } = adminValidated.admin;
    const site = siteValidated.site;
  
    // 已完成的步骤 —— 回给界面渲染「初始化过程」清单
    const steps = [];
    /**
     * 统一的失败出口：带上「卡在哪一步」，界面不用靠猜。
     */
    const fail = (status, code, message, stepKey) => {
      res.status(status).json({ error: code, message, failedStep: stepKey || null, steps });
    };
  
    // ① 服务器级连通性 —— 连不上就别往下走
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
      console.error('[init] 创建数据库失败:', error.message);
      return fail(400, 'INIT_CREATE_DB_FAILED',
        '创建数据库失败: ' + error.message
          + '（若提示权限不足，请用管理员账号在 MySQL 上执行 CREATE DATABASE 并把权限授予该账号）',
        'create-db');
    }
  
    // ③ 写 .env —— 数据库连接参数从此只有这一个来源
    const saved = envConfigService.saveDbConfigToEnv({ mysql: mysqlConfig });
    if (!saved.ok) {
      console.error('[init] 写入 .env 失败:', saved.error);
      return fail(500, 'ENV_WRITE_FAILED', saved.error, 'write-env');
    }
    steps.push({ key: 'write-env', label: '写入 .env 数据库连接参数' });
  
    // ④ 切换连接池 + 建表 + 灌默认数据
    try {
      await db.reconnectWithConfig(mysqlConfig);
      await db.createTablesIfNotExist();
      await db.initDefaultData();
      steps.push({ key: 'create-tables', label: '建立数据表并灌入默认数据' });
    } catch (error) {
      if (initPolicy.isConnectionError(error) || initPolicy.isAuthError(error)) {
        // 配置本身就是错的（连不上 / 认证不过）→ 必须回滚，
        // 否则站点下次启动就带着这份坏配置
        const rolled = envConfigService.rollbackDbConfigToEnv(saved);
        console.error('[init] 切换数据库连接失败，已回滚 .env:', error.message);
        return fail(400, initPolicy.INIT_ERROR_CODES.DB_UNREACHABLE,
          '无法连接新数据库（已保留原配置）: ' + error.message
            + (rolled.ok ? '' : '；并且 .env 回滚也失败了，请手工检查 ' + envFile.ENV_FILE),
          'create-tables');
      }
      // 表结构 / 权限问题 —— 配置是对的，留着 .env，修正后重试本接口即可
      console.error('[init] 初始化表结构失败:', error.message);
      return fail(400, 'INIT_INIT_FAILED',
        '初始化表结构失败（连接参数已写入 .env，修正后可直接重试）: ' + error.message,
        'create-tables');
    }
  
    // ⑤ 创建首个管理员
    //
    // 幂等：用户名撞上一个**已经是管理员**的账号时，不报错、不重复创建，
    // 直接往下走写标志。这是「上次跑到最后一步没写成」的恢复路径 ——
    // 标志写失败时管理员已经建好了，重跑必须能收敛到同一个结果，
    // 否则重跑会撞上「用户名已被占用」而卡死。
    try {
      const existingUser = await db.getUserByUsername(username);
      if (existingUser) {
        if (!existingUser.isAdmin) {
          return fail(409, initPolicy.INIT_ERROR_CODES.ADMIN_USERNAME_TAKEN,
            '用户名已被占用，请换一个', 'create-admin');
        }
        console.log('[init] 该用户名已是管理员账号，跳过创建（幂等重跑）');
        steps.push({ key: 'create-admin', label: '管理员账号已存在，跳过创建' });
      } else {
        // 恢复路径的保护：库里已经有管理员了，说明站点其实已经上线过，
        // 现在只是缺 .env 里的标志。这时**只允许认领已有管理员**，
        // 不允许借 Init 接口再造一个新管理员 ——
        // 否则任何能访问 /init 的人都能往一个运行中的站点里塞一个管理员账号，
        // 与「判定用管理员行数而不是表是否存在」同一条原则（见 lib/init-policy.js）。
        const adminCount = await db.countAdmins();
        if (adminCount > 0) {
          return fail(409, initPolicy.INIT_ERROR_CODES.ADMIN_USERNAME_TAKEN,
            '站点里已经有管理员账号了，不能再新建管理员。'
              + '请填你现有的管理员用户名（会跳过创建、只补 INITIALIZED 标志），'
              + '或直接在 .env 里补一行 INITIALIZED=True 后重启服务。',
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
          // 管理员是本机安装者本人创建的，不走邮箱验证流程
          emailVerified: 1
        });
        steps.push({ key: 'create-admin', label: '创建管理员账号' });
      }
    } catch (error) {
      console.error('[init] 创建管理员失败:', error.message);
      return fail(500, 'INIT_ADMIN_FAILED', '创建管理员失败: ' + error.message, 'create-admin');
    }
  
    // ⑥ 写网站设定（站点名称 + Logo）进 settings 表
    //
    // 放在管理员之后、标志之前：网站设定写失败时，管理员已经建好但标志还没写，
    // 状态判定仍是「未初始化」，向导可以原样重跑（管理员那步是幂等的）。
    try {
      // updateSettings 内部写完就会读回一次（返回 getSettings() 的结果）——
      // 拿它做「读后校验」，避免 WHERE id = 1 没命中却静默成功
      const written = await db.updateSettings({ companyName: site.companyName, logo: site.logo });
      if (!written || written.companyName !== site.companyName) {
        throw new Error('写入后读回的站点名称与写入值不一致');
      }
      steps.push({ key: 'site-settings', label: '写入网站设定（名称与 Logo）' });
    } catch (error) {
      console.error('[init] 写入网站设定失败:', error.message);
      return fail(500, 'INIT_SITE_SETTINGS_FAILED',
        '写入网站设定失败: ' + error.message + '（管理员已创建，修正后可直接重试）',
        'site-settings');
    }
  
    // ⑦ 写 INITIALIZED=True 进 .env —— 「初始化完成」的标志
    //
    // 放在最后一步：管理员真的建好了，才算初始化完成。
    // 写失败**不回滚管理员** —— 回滚等于把已经建好的账号抹掉，
    // 那比标志缺失严重得多（标志可以用向导补写，账号没了要重来）。
    // 也不关闭别的什么：让运维能原样再跑一次，走幂等路径补上标志。
    const flagged = envConfigService.saveDbConfigToEnv({ mysql: mysqlConfig, initialized: true });
    if (!flagged.ok) {
      console.error('[init] 写入 INITIALIZED 标志失败:', flagged.error);
      return fail(500, 'ENV_WRITE_FAILED',
        '管理员已创建，但写入 .env 的 INITIALIZED 标志失败: ' + flagged.error
          + '。请在 .env 里手工补一行 INITIALIZED=True 后重启服务。',
        'write-flag');
    }
    steps.push({ key: 'write-flag', label: '写入 INITIALIZED 完成标志' });
  
    // ⑧ 状态缓存失效 —— 之后所有 Init 接口都因为「已初始化」而返回 403
    initService.invalidateState();
  
    res.json({
      success: true,
      message: '初始化完成',
      database: mysqlConfig.database,
      databaseCreated: !databaseExisted,
      serverVersion: serverInfo ? serverInfo.version : null,
      // 会话签名密钥与 session 存储池在启动时绑定 —— 重启才彻底对齐
      restartRequired: true,
      steps,
      state: await buildInitPayload(await initService.getInitState(db, { force: true }))
    });
  });
  
  /**
   * Init 阶段的 Logo 上传 —— 第 3 页「网站设定」用。
   *
   * 为什么不能直接复用 /api/upload-logo：那个接口带 requireAuth，
   * 而初始化时管理员账号还不存在 —— 没有会话可鉴权。
   *
   * 为什么这里不能写成 uploadLogo.single('logo')：
   * uploadLogo 是 const 声明在文件更靠后的位置（上传安全原语那一段），
   * 路由注册的那一刻它还处在「暂时性死区」，直接引用会抛 ReferenceError。
   * 所以延迟到请求到达时再取 —— 那时整个模块早已加载完毕。
   *
   * 落盘规则与后台完全一致（用的是同一个 uploadLogo 实例）：
   * 文件名恒为 logo + 白名单后缀，绝不复用 originalname；
   * 扩展名 × mimetype 交叉校验；上限 2MB、单文件。
   */
  let initLogoUploadMiddleware = null;
  function getInitLogoUploadMiddleware() {
    if (!initLogoUploadMiddleware) {
      initLogoUploadMiddleware = uploadLogo.single('logo');
    }
    return initLogoUploadMiddleware;
  }
  
  app.post('/api/init/upload-logo', requireInitConfig, (req, res, next) => {
    getInitLogoUploadMiddleware()(req, res, next);
  }, multerErrorResponder('2MB'), convertUploadsToWebp(), (req, res) => {
    if (!req.file) {
      return res.status(400).json({ error: '没有上传文件' });
    }
    // 只回地址，不落库 —— 落库由 complete-install 一次性提交时完成，
    // 免得出现「文件已经写进去了、设定却没写」的半成品状态。
    res.json({ success: true, logo: '/uploads/' + req.file.filename });
  });
  
  /**
   * 健康检查 —— 云端负载均衡 / 容器探针用。
   * 挂在 Init 闸门之前：未初始化或数据库不可用时也返回 200，由 status 字段区分，
   * 避免探针在初始化阶段把容器反复重启（此时 /init 仍可用）。
   */
  app.get('/api/health', async (req, res) => {
    let state = null;
    try {
      state = await initService.getInitState(db);
    } catch (error) {
      console.error('[health] 状态检查失败:', error.message);
    }
    const installed = Boolean(state && state.installed);
    const dbReachable = Boolean(state && state.dbReachable);
    let tablesReady = false;
    if (installed && dbReachable) {
      try {
        const schema = await initService.describeSchema(db);
        tablesReady = schema.tablesReady === true;
      } catch (error) {
        tablesReady = false;
      }
    }
    res.json({
      status: installed ? 'ok' : 'degraded',
      installed,
      initializedFlag: Boolean(state && state.initializedFlag),
      database: {
        reachable: dbReachable,
        tablesReady,
        adminCount: state ? state.adminCount : 0
      },
      uptimeSeconds: Math.floor(process.uptime()),
      timestamp: new Date().toISOString()
    });
  });
  
  /**
   * 未初始化闸门 —— 站点还没初始化时，除 Init 相关路径外一律引导去 /init。
   *
   * fail-open 还是 fail-closed：
   *   - 确定未初始化 → 拦截（这正是要拦的情况）
   *   - 已初始化     → 放行
   *   - 无法判定（DB 异常）→ 放行。DB 挂了站点本来也用不了，如果这里
   *     fail-closed，DB 抖一下整个站点跟着挂，可运维性太差。
   *     安装**写操作**另有 requireInitAccess 闸门，那里的 fail-closed 才是关键。
   *
   * 「数据库连不上」单独处理：这时站点所有依赖数据库的功能都不可用，
   * 与其让每个接口各自抛 500，不如统一返回 503 并指向 /init ——
   * 向导就是为「把数据库连回去」准备的。
   */
  app.use(async (req, res, next) => {
    try {
      const state = await initService.getInitState(db);
      if (state.dbUnreachable) {
        if (req.path.startsWith('/api/')) {
          return res.status(503).json({ error: '数据库当前不可用', initUrl: '/init' });
        }
        return res.redirect('/init');
      }
      if (state.installed || state.undetermined) return next();
      if (req.path.startsWith('/api/')) {
        return res.status(503).json({ error: '系统尚未完成初始化', initUrl: '/init' });
      }
      return res.redirect('/init');
    } catch (error) {
      console.error('[init] 安装状态检查失败:', error.message);
      return next();
    }
  });
  
  // 关于我们页面路由
};
