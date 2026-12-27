'use strict';

/**
 * 产品、产品文档与动态路由（公开读取 + 后台管理写操作）。
 *
 * 从 server.js 抽出（拆分巨型单体）。产品上架必须人工在后台操作，
 * MCP 侧只能建草稿 —— 这条边界不随拆分改变。
 *
 * @param {import('express').Express} app
 * @param {object} deps
 */

const path = require('path');
const fs = require('fs');
const https = require('https');
const { ContentPolicyError, validateNewsIdentity } = require('../lib/content-policy');
const { SettingsPolicyError } = require('../lib/settings-policy');
const { resolveProductType } = require('../lib/product-policy');
const { TaxonomyError, normalizeTagSlugs } = require('../lib/taxonomy-policy');
const { convertUploadsToWebp } = require('../lib/image-webp');

module.exports = function registerProductRoutes(app, deps) {
  const {
    db, requireAuth, checkPublicEndpointRateLimit, writeOperationLog,
    uploadProductImage, docImageUpload, multerErrorResponder
  } = deps;

  /**
   * 校验标签 slug 数组。
   *
   * 规则：每个 slug 都必须**已存在于 tags 表**，否则整次保存被拒
   * （400 + 未知 slug 列表）。存的是 slug 而不是 name —— name 可能被改，
   * slug 才是稳定标识。
   *
   * @param {unknown} raw 调用方传入的 tags（必须是字符串数组）
   * @returns {Promise<string[]>} 归一化（去重、去空）后的 slug 列表
   * @throws {TaxonomyError} INVALID_TAGS / INVALID_SLUG / UNKNOWN_TAGS
   */
  async function resolveTagSlugs(raw) {
    const slugs = normalizeTagSlugs(raw);
    const unknown = await db.findUnknownTagSlugs(slugs);
    if (unknown.length > 0) {
      const error = new TaxonomyError('UNKNOWN_TAGS', '存在未知标签');
      error.unknown = unknown;
      throw error;
    }
    return slugs;
  }

  /**
   * 把标签校验错误翻译成 400 响应。
   *
   * @param {unknown} err
   * @param {import('express').Response} res
   * @returns {boolean} 是否已经回过响应
   */
  function respondTagError(err, res) {
    if (!(err instanceof TaxonomyError)) return false;
    if (Array.isArray(err.unknown)) {
      res.status(400).json({ error: err.message, unknown: err.unknown });
    } else {
      res.status(400).json({ error: err.message });
    }
    return true;
  }
  /**
   * 生成产品写操作日志的中文详情（价格缺省/非法时不写价格部分，避免出现 undefined）。
   *
   * @param {string} verb 新建 / 修改 / 删除
   * @param {unknown} productName
   * @param {unknown} [priceValue]
   * @returns {string}
   */
  function buildProductLogDetail(verb, productName, priceValue) {
    const displayName = typeof productName === 'string' && productName.trim() ? productName.trim() : '未命名';
    const priceNumber = typeof priceValue === 'number' ? priceValue : parseFloat(priceValue);
    const priceText = Number.isFinite(priceNumber) ? `，价格 ¥${priceNumber}` : '';
    return `${verb}产品「${displayName}」${priceText}`;
  }
  app.get('/product/', (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'public', 'product-list.html'));
  });
  
  // 获取产品列表（公开，支持分页 + 过滤）
  app.get('/api/products', checkPublicEndpointRateLimit, async (req, res) => {
    try {
      const { isCourse, search } = req.query;
      const page = Math.max(1, parseInt(req.query.page) || 1);
      const pageSize = Math.min(50, Math.max(1, parseInt(req.query.pageSize) || 20));
      const isCourseFilter = isCourse === 'true' ? true : isCourse === 'false' ? false : null;
      const result = await db.getProductsPaginated({
        isCourse: isCourseFilter,
        search: search || '',
        page,
        pageSize,
        // 前台只显示已上架的产品；草稿 / 已下架的由后台接口提供
        status: 1
      });
      res.json(result);
    } catch (e) {
      console.error('GET /api/products error:', e);
      res.status(500).json({ error: '服务器错误' });
    }
  });
  
  // 获取单个产品
  app.get('/api/products/:id', async (req, res) => {
    // parseInt + 范围校验,避免字符串 ID 走 SQL 隐式转换(性能 + 类型安全)
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: '无效的产品 ID' });
    }
    const product = await db.getProduct(id);
    if (!product) {
      return res.status(404).json({ error: 'Product not found' });
    }
    // 草稿 / 已下架的产品对前台不可见（与 /api/news/:slug 的处理一致，防泄露）
    if (product.status !== 'published') {
      return res.status(404).json({ error: 'Product not found' });
    }
    res.json(product);
  });
  
  // 公开：列出产品的已发布文档
  app.get('/api/products/:slug/docs', async (req, res) => {
    try {
      const product = await db.getProductByShortName(req.params.slug);
      if (!product) return res.status(404).json({ error: '产品不存在' });
      // 草稿 / 已下架的产品连同它的文档一起对前台隐藏
      if (product.status !== 'published') return res.status(404).json({ error: '产品不存在' });
      const docs = await db.listPublishedProductDocs(product.id);
      res.json(docs);
    } catch (e) {
      console.error('GET /api/products/:slug/docs error:', e);
      res.status(500).json({ error: '获取文档列表失败' });
    }
  });
  
  // 公开：单篇已发布文档详情
  app.get('/api/docs/:productSlug/:docSlug', async (req, res) => {
    try {
      const doc = await db.getPublishedProductDoc(req.params.productSlug, req.params.docSlug);
      if (!doc) return res.status(404).json({ error: '文档不存在或未发布' });
      res.json(doc);
    } catch (e) {
      console.error('GET /api/docs/:productSlug/:docSlug error:', e);
      res.status(500).json({ error: '获取文档失败' });
    }
  });
  
  // ============ 动态（News）公开 API ============
  
  // 公开：列出已发布动态（支持 category + 分页）
  app.get('/api/news', async (req, res) => {
    try {
      const { category, page, pageSize } = req.query;
      const news = await db.getPublishedNews({
        category: category || null,
        page: parseInt(page, 10) || 1,
        pageSize: parseInt(pageSize, 10) || 12
      });
      res.json(news);
    } catch (err) {
      console.error('[public news list]', err);
      res.status(500).json({ error: '加载失败' });
    }
  });
  
  // 公开：动态详情（按 slug）。仅返回已发布；草稿/已撤稿一律 404（防止泄露）
  app.get('/api/news/:slug', async (req, res) => {
    try {
      const news = await db.getNewsBySlug(req.params.slug);
      if (!news || news.status !== 'published') return res.status(404).json({ error: '动态不存在' });
      res.json(news);
    } catch (err) {
      console.error('[public news detail]', err);
      res.status(500).json({ error: '加载失败' });
    }
  });
  
  // 公开：阅读量原子自增（每 IP 30/min，公共端点限流 S12/S13 模式）
  app.post('/api/news/:id/view', checkPublicEndpointRateLimit, async (req, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: '无效的 id' });
      await db.incrementNewsView(id);
      res.json({ ok: true });
    } catch (err) {
      console.error('[public news view]', err);
      res.status(500).json({ error: '更新阅读量失败' });
    }
  });
  
  // 添加产品（需登录）
  app.post('/api/products', requireAuth, async (req, res) => {
    try {
      const { name, shortName, category, price, pricingTiers, description, version, platform, features, icon, featured, downloadUrl, externalLink, detailPage, image, imageDarkBg, isCourse, isSharedCode, courseLinks, repoUrls, tags } = req.body;

      if (!name) {
        return res.status(400).json({ error: 'Name is required' });
      }

      // 标签（可选）：每个 slug 都必须已存在于 tags 表，否则 400。
      let productTags;
      if (tags !== undefined) {
        try {
          productTags = await resolveTagSlugs(tags);
        } catch (tagError) {
          if (respondTagError(tagError, res)) return;
          throw tagError;
        }
      }

      // 类型矩阵（课程型 / 共享代码 / 开源产品 → 免费、仓库校验、两者互斥）
      // 改走 lib/product-policy.js 的共享实现 —— MCP 的 create_product 用的是同一份，
      // 规则只有一处，不会漂移。抛出的 ContentPolicyError.message 与原内联实现逐字一致，
      // 所以前端看到的报错文案不变。
      let productType;
      try {
        productType = resolveProductType({
          category,
          isCourse,
          isSharedCode,
          repoUrls,
          price,
          pricingTiers,
          downloadUrl,
          externalLink
        });
      } catch (err) {
        if (err instanceof ContentPolicyError) {
          return res.status(400).json({ error: err.message });
        }
        throw err;
      }

      // 产品配图地址过白名单（lib/settings-policy.js）：配图会被拼进首页 hero 的
      // CSS url() 与各处 <img src="...">，不合法时翻译成 400，而不是 500。
      let newProduct;
      try {
        newProduct = await db.addProduct({
          name,
          shortName: shortName || '',
          category: productType.category,
          price: productType.price,
          pricingTiers: productType.pricingTiers,
          description: description || '',
          version: version || '1.0.0',
          platform: platform || 'Windows',
          features: features || [],
          icon: icon || 'software',
          featured: featured || false,
          downloadUrl: productType.downloadUrl,
          externalLink: productType.externalLink,
          detailPage: detailPage || '',
          image: image || '',
          imageDarkBg: imageDarkBg || false,
          isCourse: productType.isCourse,
          isSharedCode: productType.isSharedCode,
          courseLinks: Array.isArray(courseLinks) ? courseLinks : [],
          repoUrls: productType.repoUrls,
          tags: productTags
        });
      } catch (error) {
        if (error instanceof SettingsPolicyError) {
          return res.status(400).json({ error: error.message });
        }
        throw error;
      }

      res.status(201).json(newProduct);
      // 记录操作日志
      const username = req.session.userName || req.session.username || 'admin';
      db.addOperationLog(username, 'PRODUCT_CREATE', newProduct.id, buildProductLogDetail('新建', newProduct.name, newProduct.price));
    } catch (error) {
      console.error('POST /api/products error:', error);
      res.status(500).json({ error: '创建产品失败' });
    }
  });
  
  // 更新产品（需登录）
  app.put('/api/products/:id', requireAuth, async (req, res) => {
    try {
      const { name, shortName, category, price, pricingTiers, description, version, platform, features, icon, featured, downloadUrl, externalLink, detailPage, image, imageDarkBg, isCourse, isSharedCode, courseLinks, repoUrls, tags } = req.body;

      const updates = {};
      if (name) updates.name = name;
      if (shortName !== undefined) updates.shortName = shortName;
      if (category !== undefined) updates.category = category;
      if (price !== undefined) updates.price = parseFloat(price);
      if (pricingTiers !== undefined) updates.pricingTiers = pricingTiers;
      if (description !== undefined) updates.description = description;
      if (version) updates.version = version;
      if (platform) updates.platform = platform;
      if (features) updates.features = features;
      if (icon) updates.icon = icon;
      if (featured !== undefined) updates.featured = featured;
      if (downloadUrl !== undefined) updates.downloadUrl = downloadUrl;
      if (externalLink !== undefined) updates.externalLink = externalLink;
      if (detailPage !== undefined) updates.detailPage = detailPage;
      if (image !== undefined) updates.image = image;
      if (imageDarkBg !== undefined) updates.imageDarkBg = imageDarkBg;
      if (isCourse !== undefined) updates.isCourse = isCourse === true || isCourse === 1;
      if (isSharedCode !== undefined) updates.isSharedCode = isSharedCode === true || isSharedCode === 1;
      if (courseLinks !== undefined) updates.courseLinks = Array.isArray(courseLinks) ? courseLinks : [];
      if (repoUrls !== undefined) {
        if (!Array.isArray(repoUrls)) {
          return res.status(400).json({ error: 'repoUrls 必须是数组' });
        }
        updates.repoUrls = repoUrls.filter(u => typeof u === 'string' && /^https?:\/\//i.test(u.trim()));
      }
      // 标签：传了就校验并覆盖（[] = 清空）；**不传就保持原值不变**。
      // （老调用方 —— MCP、后台表单 —— 不会带 tags 字段，不能被写成空值。）
      if (tags !== undefined) {
        try {
          updates.tags = await resolveTagSlugs(tags);
        } catch (tagError) {
          if (respondTagError(tagError, res)) return;
          throw tagError;
        }
      }
      // 互斥防御：isCourse 与 isSharedCode 不能同时为 true
      if (updates.isCourse === true && updates.isSharedCode === true) {
        return res.status(400).json({ error: '课程型与共享代码不能同时启用' });
      }
      // 开源/共享代码校验：必须至少 1 个仓库地址
      const targetCategory = updates.category;
      const needRepo = targetCategory === '开源产品' || updates.isSharedCode === true;
      if (needRepo && (!updates.repoUrls || updates.repoUrls.length === 0)) {
        const existing = await db.getProduct(req.params.id);
        if (!existing || !Array.isArray(existing.repoUrls) || existing.repoUrls.length === 0) {
          return res.status(400).json({ error: '开源/共享代码产品至少需要一个仓库地址' });
        }
        updates.repoUrls = existing.repoUrls;
      }
      // 共享代码 / 开源产品清零价格字段
      if (updates.isSharedCode === true || targetCategory === '开源产品') {
        updates.price = 0;
        updates.pricingTiers = null;
        updates.downloadUrl = '';
        updates.externalLink = false;
      }
      // 兜底：products.price 列 NOT NULL。若前端没传 price 但传了 pricingTiers（或
      // 漏传任一字段），必须设个合法值，否则 mysql2 把 undefined → NULL → 报错。
      if (updates.price === undefined || updates.price === null || Number.isNaN(updates.price)) {
        if (Array.isArray(updates.pricingTiers) && updates.pricingTiers.length > 0) {
          updates.price = 0;
        } else {
          return res.status(400).json({ error: '请填写产品基础价格' });
        }
      }

      try {
        const updated = await db.updateProduct(req.params.id, updates);
        if (!updated) {
          return res.status(404).json({ error: 'Product not found' });
        }
        // 记录操作日志
        const username = req.session.userName || req.session.username || 'admin';
        db.addOperationLog(username, 'PRODUCT_UPDATE', req.params.id, buildProductLogDetail('修改', updated.name, updated.price));
        res.json(updated);
      } catch (err) {
        // 配图地址不合法属于「数据不合法」，回 400 并带上原因；
        // 其余才是真正的数据库错误。
        if (err instanceof SettingsPolicyError) {
          return res.status(400).json({ error: err.message });
        }
        console.error('[PUT /api/products/:id] DB error:', err.code, err.sqlMessage || err.message);
        return res.status(500).json({ error: '保存失败：' + (err.sqlMessage || err.message) });
      }
    } catch (err) {
      console.error('[PUT /api/products/:id] error:', err);
      res.status(500).json({ error: '保存失败' });
    }
  });
  
  // 保存产品详情内容（富文本HTML）
  app.put('/api/products/:id/detail', requireAuth, async (req, res) => {
    const { detailContent } = req.body;
    const productId = req.params.id;
  
    const product = await db.getProduct(productId);
    if (!product) {
      return res.status(404).json({ error: 'Product not found' });
    }
  
    // 保存详情内容为HTML文件
    const detailDir = path.join(__dirname, '..', 'public', 'products');
    if (!fs.existsSync(detailDir)) {
      fs.mkdirSync(detailDir, { recursive: true });
    }
  
    const detailFileName = `product-${productId}.html`;
    const detailFilePath = path.join(detailDir, detailFileName);
  
    // 生成简单的HTML文件
    const htmlContent = `<!DOCTYPE html>
  <html lang="zh-CN">
  <head>
    <meta charset="UTF-8">
    <title>${product.name}</title>
  </head>
  <body>
  ${detailContent}
  </body>
  </html>`;
  
    fs.writeFileSync(detailFilePath, htmlContent, 'utf8');
  
    // 更新数据库中的详情页路径
    const detailPage = '/products/' + detailFileName;
    db.updateProduct(productId, { detailPage });
  
    res.json({ success: true, detailPage });
  });
  
  // 删除产品（需登录）
  app.delete('/api/products/:id', requireAuth, async (req, res) => {
    try {
      // 先获取产品信息（包含详情页路径）
      const product = await db.getProduct(req.params.id);
      if (!product) {
        return res.status(404).json({ error: 'Product not found' });
      }
  
      // 删除产品
      await db.deleteProduct(req.params.id);
  
      // 删除详情页文件(路径白名单:必须在 public/products/ 下,防 path traversal)
      if (product.detailPage) {
        const detailFilePath = path.resolve(__dirname, '..', 'public', product.detailPage);
        const productsDir = path.resolve(__dirname, '..', 'public', 'products') + path.sep;
        if (detailFilePath.startsWith(productsDir) && fs.existsSync(detailFilePath)) {
          fs.unlinkSync(detailFilePath);
        } else {
          console.warn(`Refusing to unlink detail page outside public/products/: ${product.detailPage}`);
        }
      }
  
      res.json({ success: true });
      // 记录操作日志
      const username = req.session.userName || req.session.username || 'admin';
      db.addOperationLog(username, 'PRODUCT_DELETE', req.params.id, buildProductLogDetail('删除', product.name));
    } catch (error) {
      console.error('Delete product error:', error);
      res.status(500).json({ error: '删除产品失败' });
    }
  });
  
  // 上传产品描述图片
  app.post('/api/upload-product-image', requireAuth, uploadProductImage.single('image'), multerErrorResponder('5MB'), convertUploadsToWebp(), (req, res) => {
    if (!req.file) {
      return res.status(400).json({ error: '没有上传文件' });
    }
  
    const imagePath = '/uploads/products/' + req.file.filename;
    res.json({ path: imagePath, filename: req.file.filename });
  });
  
  // ============================================================================
  // Admin API: 产品管理（草稿 / 上架）
  //
  // 前台的 /api/products 只返回已上架的产品；草稿与已下架的产品只能在后台看到。
  // 上架动作**只能由人点**（MCP 没有上架工具），AI 建出来的产品一律是草稿。
  // ============================================================================
  
  // Admin: 列出全部产品（含草稿 / 已下架）
  app.get('/api/admin/products', requireAuth, async (req, res) => {
    try {
      const { search, category, status } = req.query;
      const page = Math.max(1, parseInt(req.query.page, 10) || 1);
      const pageSize = Math.min(100, Math.max(1, parseInt(req.query.pageSize, 10) || 50));
  
      // status：'published' | 'draft' | 不传（全部）
      let statusFilter;
      if (status === 'published') statusFilter = 1;
      else if (status === 'draft') statusFilter = 0;
  
      const result = await db.getProductsPaginated({
        search: typeof search === 'string' ? search : '',
        category: typeof category === 'string' ? category : '',
        page,
        pageSize,
        status: statusFilter
      });
      res.json(result);
    } catch (e) {
      console.error('GET /api/admin/products error:', e);
      res.status(500).json({ error: '获取产品列表失败' });
    }
  });
  
  // Admin: 单个产品详情（草稿也返回）
  app.get('/api/admin/products/:id', requireAuth, async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: '无效的产品 ID' });
    }
    try {
      const product = await db.getProduct(id);
      if (!product) {
        return res.status(404).json({ error: 'Product not found' });
      }
      // 附带课程链接：后台表单要能读出既有链接并编辑，
      // 之前只返回 db.getProduct（不含 courseLinks）→ 页面永远读不到链接，
      // 只能靠「不提交 courseLinks」来避免误删（那等于没法编辑）。
      product.courseLinks = await db.getProductLinks(id);
      res.json(product);
    } catch (e) {
      console.error('GET /api/admin/products/:id error:', e);
      res.status(500).json({ error: '获取产品失败' });
    }
  });
  
  // Admin: 上架产品（草稿 → 前台可见）
  app.post('/api/admin/products/:id/publish', requireAuth, async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: '无效的产品 ID' });
    }
    try {
      const product = await db.getProduct(id);
      if (!product) {
        return res.status(404).json({ error: 'Product not found' });
      }
      if (product.status === 'published') {
        return res.status(400).json({ error: '该产品已经是上架状态' });
      }
      await db.setProductStatus(id, true);
      writeOperationLog('PRODUCT_PUBLISH', req.session.userName || req.session.username || 'admin', `Product #${id}: ${product.name}`);
      res.json({ success: true, status: 'published' });
    } catch (e) {
      console.error('POST /api/admin/products/:id/publish error:', e);
      res.status(500).json({ error: '上架失败' });
    }
  });
  
  // Admin: 下架产品（前台立即不可见）
  app.post('/api/admin/products/:id/unpublish', requireAuth, async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: '无效的产品 ID' });
    }
    try {
      const product = await db.getProduct(id);
      if (!product) {
        return res.status(404).json({ error: 'Product not found' });
      }
      if (product.status !== 'published') {
        return res.status(400).json({ error: '该产品已经是下架状态' });
      }
      await db.setProductStatus(id, false);
      writeOperationLog('PRODUCT_UNPUBLISH', req.session.userName || req.session.username || 'admin', `Product #${id}: ${product.name}`);
      res.json({ success: true, status: 'draft' });
    } catch (e) {
      console.error('POST /api/admin/products/:id/unpublish error:', e);
      res.status(500).json({ error: '下架失败' });
    }
  });
  
  // ============================================================================
  // Admin API: product docs CRUD (Task 13)
  // ============================================================================
  
  // Admin: list all docs for a product (including drafts)
  app.get('/api/admin/products/:productId/docs', requireAuth, async (req, res) => {
    try {
      const productId = parseInt(req.params.productId, 10);
      if (!Number.isInteger(productId) || productId <= 0) {
        return res.status(400).json({ error: '无效的 productId' });
      }
      const docs = await db.listProductDocsByProduct(productId);
      res.json(docs);
    } catch (e) {
      console.error('Admin list docs error:', e);
      res.status(500).json({ error: '获取失败' });
    }
  });
  
  // Admin: create a doc
  app.post('/api/admin/products/:productId/docs', requireAuth, async (req, res) => {
    try {
      const productId = parseInt(req.params.productId, 10);
      if (!Number.isInteger(productId) || productId <= 0) {
        return res.status(400).json({ error: '无效的 productId' });
      }
      const { title, slug, content_html, excerpt, sort_order } = req.body;
      if (!title || !slug || !content_html) {
        return res.status(400).json({ error: 'title, slug, content_html 必填' });
      }
      if (!/^[a-z0-9-]+$/.test(slug)) {
        return res.status(400).json({ error: 'slug 只能包含小写字母、数字、连字符' });
      }
      const username = req.session.userName || req.session.username || 'admin';
      const result = await db.createProductDoc({
        product_id: productId,
        title, slug, content_html, excerpt, sort_order,
        author_username: username
      });
      writeOperationLog('PRODUCT_DOC_CREATE', username, `Doc #${result.insertId} (product ${productId})`);
      res.json({ success: true, id: result.insertId });
    } catch (e) {
      if (e.code === 'ER_DUP_ENTRY') {
        return res.status(400).json({ error: '同产品下 slug 已存在' });
      }
      console.error('Admin create doc error:', e);
      res.status(500).json({ error: '创建失败' });
    }
  });
  
  // Admin: get one doc
  app.get('/api/admin/docs/:docId', requireAuth, async (req, res) => {
    try {
      const id = parseInt(req.params.docId, 10);
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: '无效的 docId' });
      const doc = await db.getProductDocById(id);
      if (!doc) return res.status(404).json({ error: '文档不存在' });
      res.json(doc);
    } catch (e) {
      console.error('Admin get doc error:', e);
      res.status(500).json({ error: '获取失败' });
    }
  });
  
  // Admin: update doc content (NOT status)
  app.put('/api/admin/docs/:docId', requireAuth, async (req, res) => {
    try {
      const id = parseInt(req.params.docId, 10);
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: '无效的 docId' });
      const { title, slug, content_html, excerpt, sort_order } = req.body;
      if (!title || !slug || !content_html) {
        return res.status(400).json({ error: 'title, slug, content_html 必填' });
      }
      if (!/^[a-z0-9-]+$/.test(slug)) {
        return res.status(400).json({ error: 'slug 只能包含小写字母、数字、连字符' });
      }
      await db.updateProductDoc(id, { title, slug, content_html, excerpt, sort_order });
      const username = req.session.userName || req.session.username || 'admin';
      writeOperationLog('PRODUCT_DOC_UPDATE', username, `Doc #${id}`);
      res.json({ success: true });
    } catch (e) {
      if (e.code === 'ER_DUP_ENTRY') {
        return res.status(400).json({ error: '同产品下 slug 已存在' });
      }
      console.error('Admin update doc error:', e);
      res.status(500).json({ error: '更新失败' });
    }
  });
  
  // Admin: delete doc
  app.delete('/api/admin/docs/:docId', requireAuth, async (req, res) => {
    try {
      const id = parseInt(req.params.docId, 10);
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: '无效的 docId' });
  
      // 清理 content_html 中的孤立图片
      const doc = await db.getProductDocById(id);
      let cleanedCount = 0;
      if (doc && doc.content_html) {
        const imgRegex = /<img[^>]+src=["']([^"']+\/uploads\/doc-images\/[^"']+)["']/gi;
        let match;
        while ((match = imgRegex.exec(doc.content_html)) !== null) {
          const imgUrl = match[1];
          // imgUrl 可能是 "http://host/uploads/..." 或 "/uploads/..." 形式
          let relPath;
          try {
            const url = new URL(imgUrl);
            relPath = url.pathname.replace(/^\//, '');
          } catch {
            // 不是完整 URL，按相对路径处理
            relPath = imgUrl.replace(/^\//, '');
          }
          const imgPath = path.join(__dirname, '..', 'public', relPath);
          try {
            await fs.promises.unlink(imgPath);
            cleanedCount++;
          } catch (e) {
            if (e.code !== 'ENOENT') console.warn('Failed to delete orphan image:', imgPath, e.message);
          }
        }
      }
  
      await db.deleteProductDoc(id);
      const username = req.session.userName || req.session.username || 'admin';
      writeOperationLog('PRODUCT_DOC_DELETE', username, `Doc #${id} (cleaned ${cleanedCount} images)`);
      res.json({ success: true, cleanedImages: cleanedCount });
    } catch (e) {
      console.error('Admin delete doc error:', e);
      res.status(500).json({ error: '删除失败' });
    }
  });
  
  // Admin: publish doc
  app.post('/api/admin/docs/:docId/publish', requireAuth, async (req, res) => {
    try {
      const id = parseInt(req.params.docId, 10);
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: '无效的 docId' });
      await db.publishProductDoc(id);
      const username = req.session.userName || req.session.username || 'admin';
      writeOperationLog('PRODUCT_DOC_PUBLISH', username, `Doc #${id}`);
      res.json({ success: true });
    } catch (e) {
      console.error('Admin publish doc error:', e);
      res.status(500).json({ error: '发布失败' });
    }
  });
  
  // Admin: unpublish doc
  app.post('/api/admin/docs/:docId/unpublish', requireAuth, async (req, res) => {
    try {
      const id = parseInt(req.params.docId, 10);
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: '无效的 docId' });
      await db.unpublishProductDoc(id);
      const username = req.session.userName || req.session.username || 'admin';
      writeOperationLog('PRODUCT_DOC_UNPUBLISH', username, `Doc #${id}`);
      res.json({ success: true });
    } catch (e) {
      console.error('Admin unpublish doc error:', e);
      res.status(500).json({ error: '撤稿失败' });
    }
  });
  
  // ============ 动态（News）Admin API ============
  
  // Admin: 列出全部动态（含草稿）
  app.get('/api/admin/news', requireAuth, async (req, res) => {
    try {
      const news = await db.getAllNews();
      res.json(news);
    } catch (err) {
      console.error('[admin news list]', err);
      res.status(500).json({ error: '加载失败' });
    }
  });
  
  // Admin: 单条动态详情
  app.get('/api/admin/news/:id', requireAuth, async (req, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: '无效的 id' });
      const news = await db.getNews(id);
      if (!news) return res.status(404).json({ error: '动态不存在' });
      res.json(news);
    } catch (err) {
      console.error('[admin news get]', err);
      res.status(500).json({ error: '加载失败' });
    }
  });
  
  // Admin: 新建动态
  app.post('/api/admin/news', requireAuth, async (req, res) => {
    try {
      const { title, slug, excerpt, content_html, cover_image, category, is_pinned, sort_order, tags } = req.body;
      // 标题/slug 规则走共享模块（lib/content-policy.js），与 MCP 端同一套规则、同一份文案
      let identity;
      try {
        identity = validateNewsIdentity({ title, slug });
      } catch (err) {
        if (err instanceof ContentPolicyError) return res.status(400).json({ error: err.message });
        throw err;
      }
      // 标签（可选）：每个 slug 都必须已存在于 tags 表。
      let newsTags;
      if (tags !== undefined) {
        try {
          newsTags = await resolveTagSlugs(tags);
        } catch (tagError) {
          if (respondTagError(tagError, res)) return;
          throw tagError;
        }
      }
      const result = await db.createNews({
        title: identity.title, slug: identity.slug, excerpt,
        contentHtml: content_html,
        coverImage: cover_image,
        category,
        isPinned: is_pinned === true || is_pinned === 1,
        sortOrder: parseInt(sort_order, 10) || 0,
        tags: newsTags
      });
      const username = req.session.userName || req.session.username || 'admin';
      writeOperationLog('NEWS_CREATE', username, `News #${result.id} (${identity.slug})`);
      // 回读整行（含归一化后的 tags），桌面端不必再 GET 一次。
      const created = await db.getNews(result.id);
      res.json(created || Object.assign({ success: true }, result, { tags: newsTags || [] }));
    } catch (err) {
      console.error('[admin news create]', err);
      if (err.code === 'ER_DUP_ENTRY') return res.status(400).json({ error: 'slug 已存在' });
      res.status(500).json({ error: '创建失败' });
    }
  });
  
  // Admin: 更新动态
  app.put('/api/admin/news/:id', requireAuth, async (req, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: '无效的 id' });
      const { title, slug, excerpt, content_html, cover_image, category, is_pinned, sort_order, tags } = req.body;
      // 与创建端点共用同一份标题/slug 校验规则
      let identity;
      try {
        identity = validateNewsIdentity({ title, slug });
      } catch (err) {
        if (err instanceof ContentPolicyError) return res.status(400).json({ error: err.message });
        throw err;
      }
      // 标签：传了就校验并覆盖（[] = 清空）；不传则保持原值不变。
      let newsTags;
      if (tags !== undefined) {
        try {
          newsTags = await resolveTagSlugs(tags);
        } catch (tagError) {
          if (respondTagError(tagError, res)) return;
          throw tagError;
        }
      }
      const existing = await db.getNews(id);
      if (!existing) return res.status(404).json({ error: '动态不存在' });
      await db.updateNews(id, {
        title: identity.title, slug: identity.slug, excerpt,
        contentHtml: content_html,
        coverImage: cover_image,
        category,
        isPinned: is_pinned === true || is_pinned === 1,
        sortOrder: parseInt(sort_order, 10) || 0,
        tags: newsTags
      });
      const username = req.session.userName || req.session.username || 'admin';
      writeOperationLog('NEWS_UPDATE', username, `News #${id} (${identity.slug || ''})`);
      const resultTags = newsTags !== undefined ? newsTags : (Array.isArray(existing.tags) ? existing.tags : []);
      res.json({ ok: true, tags: resultTags });
    } catch (err) {
      console.error('[admin news update]', err);
      if (err.code === 'ER_DUP_ENTRY') return res.status(400).json({ error: 'slug 已存在' });
      res.status(500).json({ error: '更新失败' });
    }
  });
  
  // Admin: 删除动态
  app.delete('/api/admin/news/:id', requireAuth, async (req, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: '无效的 id' });
      const existing = await db.getNews(id);
      if (!existing) return res.status(404).json({ error: '动态不存在' });
      await db.deleteNews(id);
      const username = req.session.userName || req.session.username || 'admin';
      writeOperationLog('NEWS_DELETE', username, `News #${id}`);
      res.json({ ok: true });
    } catch (err) {
      console.error('[admin news delete]', err);
      res.status(500).json({ error: '删除失败' });
    }
  });
  
  // Admin: 发布动态
  app.post('/api/admin/news/:id/publish', requireAuth, async (req, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: '无效的 id' });
      const existing = await db.getNews(id);
      if (!existing) return res.status(404).json({ error: '动态不存在' });
      await db.publishNews(id);
      const username = req.session.userName || req.session.username || 'admin';
      writeOperationLog('NEWS_PUBLISH', username, `News #${id}`);
      res.json({ ok: true });
    } catch (err) {
      console.error('[admin news publish]', err);
      res.status(500).json({ error: '发布失败' });
    }
  });
  
  // Admin: 撤稿动态
  app.post('/api/admin/news/:id/unpublish', requireAuth, async (req, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: '无效的 id' });
      const existing = await db.getNews(id);
      if (!existing) return res.status(404).json({ error: '动态不存在' });
      await db.unpublishNews(id);
      const username = req.session.userName || req.session.username || 'admin';
      writeOperationLog('NEWS_UNPUBLISH', username, `News #${id}`);
      res.json({ ok: true });
    } catch (err) {
      console.error('[admin news unpublish]', err);
      res.status(500).json({ error: '撤稿失败' });
    }
  });
  
  // TinyMCE image upload handler
  app.post('/api/upload-doc-image', requireAuth, docImageUpload.single('file'), multerErrorResponder('5MB'), convertUploadsToWebp(), (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ error: '未上传文件' });
      // 修复 I9: 用 path.relative(publicDir, file.path) 构造相对路径,避免 split('uploads/doc-images') 字符串扫描脆弱性
      //         (旧实现可能在 windows 路径或多层 uploads 目录时匹配错位)
      const publicDir = path.join(__dirname, '..', 'public');
      const relPath = '/' + path.relative(publicDir, req.file.path).split(path.sep).join('/');
      const username = req.session.userName || req.session.username || 'admin';
      writeOperationLog('DOC_IMAGE_UPLOAD', username, `${req.file.filename} (${req.file.size} bytes)`);
      res.json({ location: relPath });
    } catch (e) {
      console.error('Upload doc image error:', e);
      res.status(500).json({ error: '上传失败' });
    }
  });
  
  // 订阅邮箱
};
