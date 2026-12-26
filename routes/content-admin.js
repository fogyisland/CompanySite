'use strict';

/**
 * 内容管理路由：分类（categories）、标签（tags）与横条（banners）的后台 API。
 *
 * 全部挂 requireAuth —— 这些接口决定前台看到的分类/标签词表与首页横条，
 * 任何未登录的写入都是越权。
 *
 * 与前台的关系（重要）：
 *   - products.category / news.category 仍然存**分类的显示名**，
 *     前台页面照旧读这两个字段展示与筛选，本模块不改变这个约定。
 *   - 分类改名时同步更新引用它的产品 / 动态，保证词表与引用不脱节。
 *   - products.tags / news.tags 存的是**标签 slug** 的 JSON 数组。
 *
 * @param {import('express').Express} app
 * @param {object} deps
 */

const {
  TaxonomyError,
  CATEGORY_TYPES,
  CATEGORY_NAME_MAX_LENGTH,
  CATEGORY_SLUG_MAX_LENGTH,
  TAG_NAME_MAX_LENGTH,
  TAG_SLUG_MAX_LENGTH,
  CATEGORY_SLUG_PREFIX,
  TAG_SLUG_PREFIX,
  buildSlug,
  isValidSlug,
  resolveUniqueSlug,
  normalizeCategoryType,
  normalizeCategoryName,
  normalizeTagName,
  normalizeSortOrder
} = require('../lib/taxonomy-policy');

const { SettingsPolicyError, assertSafeBanners } = require('../lib/settings-policy');

module.exports = function registerContentAdminRoutes(app, deps) {
  const { db, requireAuth, writeOperationLog } = deps || {};

  /**
   * 记一条操作日志（文件日志，不依赖数据库）。
   *
   * writeOperationLog 是可选依赖：即便调用方没传，日志缺失也不能让
   * 接口失败 —— 内容已经写进库了，日志只是审计辅助。
   *
   * @param {import('express').Request} req
   * @param {string} action
   * @param {string} details
   */
  function logOperation(req, action, details) {
    if (typeof writeOperationLog !== 'function') return;
    try {
      const username = (req.session && (req.session.userName || req.session.username)) || 'admin';
      writeOperationLog(action, username, details);
    } catch (err) {
      console.error('[content-admin] 写操作日志失败:', err.message);
    }
  }

  /**
   * 解析路径里的 id：必须是正整数。
   *
   * @param {unknown} raw
   * @returns {number} 0 表示非法
   */
  function parseId(raw) {
    const id = parseInt(raw, 10);
    if (!Number.isInteger(id) || id <= 0) return 0;
    return id;
  }

  /**
   * 把领域校验错误翻译成 400。
   *
   * @param {unknown} err
   * @returns {boolean} 是否已经处理（已回过响应）
   */
  function respondDomainError(err, res) {
    if (err instanceof TaxonomyError) {
      res.status(400).json({ error: err.message });
      return true;
    }
    return false;
  }

  // ==========================================================================
  // 分类（categories）
  // ==========================================================================

  // 列出分类（可按 type 过滤）
  //
  // type 过滤语义：
  //   products → type 为 products 或 both 的
  //   news    → type 为 news 或 both 的
  //   both    → type 为 both 的（两边通用）
  //   不传     → 全部
  app.get('/api/admin/categories', requireAuth, async (req, res) => {
    try {
      const rawType = req.query ? req.query.type : undefined;
      const type = typeof rawType === 'string' ? rawType.trim().toLowerCase() : '';
      if (type && CATEGORY_TYPES.indexOf(type) === -1) {
        return res.status(400).json({ error: '无效的分类类型' });
      }
      const items = await db.listCategories(type ? { type } : {});
      res.json({ items });
    } catch (err) {
      console.error('GET /api/admin/categories error:', err);
      res.status(500).json({ error: '获取分类列表失败' });
    }
  });

  // 新建分类
  app.post('/api/admin/categories', requireAuth, async (req, res) => {
    try {
      const body = req.body || {};

      let name;
      let type;
      let sortOrder;
      try {
        name = normalizeCategoryName(body.name, CATEGORY_NAME_MAX_LENGTH);
        type = normalizeCategoryType(body.type);
        sortOrder = normalizeSortOrder(body.sortOrder);
      } catch (err) {
        if (respondDomainError(err, res)) return;
        throw err;
      }

      const sameName = await db.findCategoryByName(name);
      if (sameName) {
        return res.status(409).json({ error: '分类名称已存在' });
      }

      let slug;
      if (body.slug !== undefined && body.slug !== null && body.slug !== '') {
        if (typeof body.slug !== 'string') {
          return res.status(400).json({ error: 'slug 必须是字符串' });
        }
        const rawSlug = body.slug.trim().toLowerCase();
        if (!isValidSlug(rawSlug) || rawSlug.length > CATEGORY_SLUG_MAX_LENGTH) {
          return res.status(400).json({
            error: `slug 仅允许小写字母、数字与连字符，且长度不能超过 ${CATEGORY_SLUG_MAX_LENGTH} 个字符`
          });
        }
        const sameSlug = await db.findCategoryBySlug(rawSlug);
        if (sameSlug) {
          return res.status(409).json({ error: '分类 slug 已存在' });
        }
        slug = rawSlug;
      } else {
        // 自动生成：名字里的 ASCII 词优先，纯中文走 cat-<短哈希>，并保证唯一
        const base = buildSlug(name, { prefix: CATEGORY_SLUG_PREFIX, maxLength: CATEGORY_SLUG_MAX_LENGTH });
        slug = await resolveUniqueSlug(
          base,
          async (candidate) => Boolean(await db.findCategoryBySlug(candidate)),
          { maxLength: CATEGORY_SLUG_MAX_LENGTH }
        );
      }

      const created = await db.createCategory({ name, slug, type, sortOrder });
      logOperation(req, 'CATEGORY_CREATE', `Category #${created.id} (${name} / ${slug})`);
      res.status(201).json({ success: true, id: created.id, slug: created.slug });
    } catch (err) {
      if (err && err.code === 'ER_DUP_ENTRY') {
        return res.status(409).json({ error: '分类名称或 slug 已存在' });
      }
      console.error('POST /api/admin/categories error:', err);
      res.status(500).json({ error: '创建分类失败' });
    }
  });

  // 更新分类（改名会同步更新引用它的产品 / 动态）
  app.put('/api/admin/categories/:id', requireAuth, async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (!id) {
        return res.status(400).json({ error: '无效的分类 ID' });
      }

      const current = await db.getCategoryById(id);
      if (!current) {
        return res.status(404).json({ error: '分类不存在' });
      }

      const body = req.body || {};
      const payload = {};

      if (body.name !== undefined) {
        let name;
        try {
          name = normalizeCategoryName(body.name, CATEGORY_NAME_MAX_LENGTH);
        } catch (err) {
          if (respondDomainError(err, res)) return;
          throw err;
        }
        if (name !== current.name) {
          const sameName = await db.findCategoryByName(name);
          if (sameName && Number(sameName.id) !== id) {
            return res.status(409).json({ error: '分类名称已存在' });
          }
        }
        payload.name = name;
      }

      if (body.slug !== undefined) {
        const slug = typeof body.slug === 'string' ? body.slug.trim().toLowerCase() : '';
        if (!isValidSlug(slug) || slug.length > CATEGORY_SLUG_MAX_LENGTH) {
          return res.status(400).json({
            error: `slug 仅允许小写字母、数字与连字符，且长度不能超过 ${CATEGORY_SLUG_MAX_LENGTH} 个字符`
          });
        }
        if (slug !== current.slug) {
          const sameSlug = await db.findCategoryBySlug(slug);
          if (sameSlug && Number(sameSlug.id) !== id) {
            return res.status(409).json({ error: '分类 slug 已存在' });
          }
        }
        payload.slug = slug;
      }

      if (body.type !== undefined) {
        try {
          payload.type = normalizeCategoryType(body.type);
        } catch (err) {
          if (respondDomainError(err, res)) return;
          throw err;
        }
      }

      if (body.sortOrder !== undefined) {
        try {
          payload.sortOrder = normalizeSortOrder(body.sortOrder);
        } catch (err) {
          if (respondDomainError(err, res)) return;
          throw err;
        }
      }

      const updated = await db.updateCategory(id, payload);
      if (!updated) {
        return res.status(404).json({ error: '分类不存在' });
      }
      logOperation(req, 'CATEGORY_UPDATE', `Category #${id} (${updated.name} / ${updated.slug})`);
      res.json({ success: true });
    } catch (err) {
      if (err && err.code === 'ER_DUP_ENTRY') {
        return res.status(409).json({ error: '分类名称或 slug 已存在' });
      }
      console.error('PUT /api/admin/categories/:id error:', err);
      res.status(500).json({ error: '更新分类失败' });
    }
  });

  // 删除分类（分类下还有内容时拒绝删除）
  app.delete('/api/admin/categories/:id', requireAuth, async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (!id) {
        return res.status(400).json({ error: '无效的分类 ID' });
      }

      const current = await db.getCategoryById(id);
      if (!current) {
        return res.status(404).json({ error: '分类不存在' });
      }

      const usage = await db.countCategoryUsage(current.name);
      const productCount = usage && usage.productCount ? usage.productCount : 0;
      const newsCount = usage && usage.newsCount ? usage.newsCount : 0;
      if (productCount + newsCount > 0) {
        return res.status(409).json({
          error: '该分类下还有内容，无法删除',
          productCount,
          newsCount
        });
      }

      await db.deleteCategory(id);
      logOperation(req, 'CATEGORY_DELETE', `Category #${id} (${current.name})`);
      res.json({ success: true });
    } catch (err) {
      console.error('DELETE /api/admin/categories/:id error:', err);
      res.status(500).json({ error: '删除分类失败' });
    }
  });

  // ==========================================================================
  // 标签（tags）
  // ==========================================================================

  // 列出标签（含引用次数）
  app.get('/api/admin/tags', requireAuth, async (req, res) => {
    try {
      const items = await db.listTags();
      res.json({ items });
    } catch (err) {
      console.error('GET /api/admin/tags error:', err);
      res.status(500).json({ error: '获取标签列表失败' });
    }
  });

  // 新建标签
  app.post('/api/admin/tags', requireAuth, async (req, res) => {
    try {
      const body = req.body || {};

      let name;
      try {
        name = normalizeTagName(body.name, TAG_NAME_MAX_LENGTH);
      } catch (err) {
        if (respondDomainError(err, res)) return;
        throw err;
      }

      const sameName = await db.findTagByName(name);
      if (sameName) {
        return res.status(409).json({ error: '标签名称已存在' });
      }

      let slug;
      if (body.slug !== undefined && body.slug !== null && body.slug !== '') {
        if (typeof body.slug !== 'string') {
          return res.status(400).json({ error: 'slug 必须是字符串' });
        }
        const rawSlug = body.slug.trim().toLowerCase();
        if (!isValidSlug(rawSlug) || rawSlug.length > TAG_SLUG_MAX_LENGTH) {
          return res.status(400).json({
            error: `slug 仅允许小写字母、数字与连字符，且长度不能超过 ${TAG_SLUG_MAX_LENGTH} 个字符`
          });
        }
        const sameSlug = await db.findTagBySlug(rawSlug);
        if (sameSlug) {
          return res.status(409).json({ error: '标签 slug 已存在' });
        }
        slug = rawSlug;
      } else {
        const base = buildSlug(name, { prefix: TAG_SLUG_PREFIX, maxLength: TAG_SLUG_MAX_LENGTH });
        slug = await resolveUniqueSlug(
          base,
          async (candidate) => Boolean(await db.findTagBySlug(candidate)),
          { maxLength: TAG_SLUG_MAX_LENGTH }
        );
      }

      const created = await db.createTag({ name, slug });
      logOperation(req, 'TAG_CREATE', `Tag #${created.id} (${name} / ${slug})`);
      res.status(201).json({ success: true, id: created.id, slug: created.slug });
    } catch (err) {
      if (err && err.code === 'ER_DUP_ENTRY') {
        return res.status(409).json({ error: '标签名称或 slug 已存在' });
      }
      console.error('POST /api/admin/tags error:', err);
      res.status(500).json({ error: '创建标签失败' });
    }
  });

  // 更新标签
  app.put('/api/admin/tags/:id', requireAuth, async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (!id) {
        return res.status(400).json({ error: '无效的标签 ID' });
      }

      const current = await db.getTagById(id);
      if (!current) {
        return res.status(404).json({ error: '标签不存在' });
      }

      const body = req.body || {};
      const payload = {};

      if (body.name !== undefined) {
        let name;
        try {
          name = normalizeTagName(body.name, TAG_NAME_MAX_LENGTH);
        } catch (err) {
          if (respondDomainError(err, res)) return;
          throw err;
        }
        if (name !== current.name) {
          const sameName = await db.findTagByName(name);
          if (sameName && Number(sameName.id) !== id) {
            return res.status(409).json({ error: '标签名称已存在' });
          }
        }
        payload.name = name;
      }

      if (body.slug !== undefined) {
        const slug = typeof body.slug === 'string' ? body.slug.trim().toLowerCase() : '';
        if (!isValidSlug(slug) || slug.length > TAG_SLUG_MAX_LENGTH) {
          return res.status(400).json({
            error: `slug 仅允许小写字母、数字与连字符，且长度不能超过 ${TAG_SLUG_MAX_LENGTH} 个字符`
          });
        }
        if (slug !== current.slug) {
          const sameSlug = await db.findTagBySlug(slug);
          if (sameSlug && Number(sameSlug.id) !== id) {
            return res.status(409).json({ error: '标签 slug 已存在' });
          }
        }
        payload.slug = slug;
      }

      const updated = await db.updateTag(id, payload);
      if (!updated) {
        return res.status(404).json({ error: '标签不存在' });
      }
      logOperation(req, 'TAG_UPDATE', `Tag #${id} (${updated.name} / ${updated.slug})`);
      res.json({ success: true });
    } catch (err) {
      if (err && err.code === 'ER_DUP_ENTRY') {
        return res.status(409).json({ error: '标签名称或 slug 已存在' });
      }
      console.error('PUT /api/admin/tags/:id error:', err);
      res.status(500).json({ error: '更新标签失败' });
    }
  });

  // 删除标签（仍被内容引用时拒绝删除）
  app.delete('/api/admin/tags/:id', requireAuth, async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (!id) {
        return res.status(400).json({ error: '无效的标签 ID' });
      }

      const current = await db.getTagById(id);
      if (!current) {
        return res.status(404).json({ error: '标签不存在' });
      }

      const usageCount = await db.countTagUsage(current.slug);
      if (usageCount > 0) {
        return res.status(409).json({ error: '该标签仍在使用中', usageCount });
      }

      await db.deleteTag(id);
      logOperation(req, 'TAG_DELETE', `Tag #${id} (${current.slug})`);
      res.json({ success: true });
    } catch (err) {
      console.error('DELETE /api/admin/tags/:id error:', err);
      res.status(500).json({ error: '删除标签失败' });
    }
  });

  // ==========================================================================
  // 横条（banners）
  // ==========================================================================

  // 读取横条列表
  app.get('/api/admin/banners', requireAuth, async (req, res) => {
    try {
      const settings = await db.getSettings();
      const items = settings && Array.isArray(settings.banners) ? settings.banners : [];
      res.json({ items });
    } catch (err) {
      console.error('GET /api/admin/banners error:', err);
      res.status(500).json({ error: '获取横条列表失败' });
    }
  });

  // 整组覆盖横条（与 POST /api/banners 同语义：覆盖 + 白名单校验）
  app.put('/api/admin/banners', requireAuth, async (req, res) => {
    try {
      const body = req.body || {};
      const items = body.items;
      if (!Array.isArray(items)) {
        return res.status(400).json({ error: 'Invalid banners data' });
      }

      let sanitized;
      try {
        sanitized = assertSafeBanners(items);
      } catch (err) {
        if (err instanceof SettingsPolicyError) {
          return res.status(400).json({ error: err.message });
        }
        throw err;
      }

      await db.updateSettings({ banners: sanitized });
      logOperation(req, 'BANNERS_UPDATE', `Banners: ${sanitized.length} 条`);
      res.json({ items: sanitized });
    } catch (err) {
      console.error('PUT /api/admin/banners error:', err);
      res.status(500).json({ error: '保存横条失败' });
    }
  });
};
