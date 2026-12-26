'use strict';

/**
 * 产品 CRUD、分页搜索、课程链接与上架状态。
 *
 * 由 db.js 拆分而来；对外 API 统一由 db/index.js 聚合，调用方无需改动。
 */

const { getPool, query } = require('./pool');

const { assertSafeImageUrl } = require('../lib/settings-policy');
const { parseTagsJson, serializeTags } = require('../lib/taxonomy-policy');

// Transaction helper: runs `fn(conn)` inside a single MySQL connection with
// begin/commit/rollback. The connection is released back to the pool even on
// throw. Use this when a code path does multi-statement writes that must be
// all-or-nothing (e.g., approve-payment: update order status + insert
// activation codes). Without this, a partial failure leaves the order paid
// but with missing codes (I14).
// products.repo_urls 存的是 JSON 数组；mysql2 驱动对 JSON 列有时返回 string、有时返回 parsed array，统一定义
function parseRepoUrls(v) {
  if (v == null) return [];
  if (Array.isArray(v)) return v.filter(u => typeof u === 'string' && u.trim());
  if (typeof v === 'string') {
    try {
      const arr = JSON.parse(v);
      return Array.isArray(arr) ? arr.filter(u => typeof u === 'string' && u.trim()) : [];
    } catch { return []; }
  }
  return [];
}

/**
 * products.status（tinyint）→ API 层的字符串状态。
 *
 * 该列此前一直是「死列」：建表时有、索引也在，但没有任何代码读它或按它过滤，
 * 于是无法区分「草稿」与「已上架」。现在它承担草稿/上架开关：
 *   1 = 已上架（前台可见）  0 = 草稿 / 已下架（前台不可见）
 *
 * 用字符串而非 0/1 对外表达，与 news.status、product_docs.status 保持同一套词汇。
 */
function mapProductStatus(value) {
  return Number(value) === 1 ? 'published' : 'draft';
}

async function getAllProducts() {
  const [rows] = await getPool().query("SELECT * FROM products ORDER BY id DESC");
  return rows.map(row => ({
    id: row.id,
    name: row.name,
    shortName: row.short_name,
    category: row.category,
    price: row.price,
    pricingTiers: row.pricing_tiers ? JSON.parse(row.pricing_tiers) : null,
    description: row.description,
    version: row.version,
    platform: row.platform,
    features: row.features ? JSON.parse(row.features) : [],
    icon: row.icon,
    featured: row.featured === 1,
    downloadUrl: row.download_url,
    externalLink: row.external_link === 1,
    detailPage: row.detail_page,
    image: row.image,
    imageDarkBg: row.image_dark_bg === 1,
    isCourse: row.is_course === 1,
    isSharedCode: row.is_shared_code === 1,
    repoUrls: parseRepoUrls(row.repo_urls),
    tags: parseTagsJson(row.tags),
    status: mapProductStatus(row.status),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }));
}

/**
 * 分页列出产品。
 *
 * status 参数（可选）：
 *   undefined → 不按上架状态过滤（后台用，要看到草稿）
 *   1        → 只返回已上架（前台用，草稿必须挡住）
 *   0        → 只返回草稿
 */
async function getProductsPaginated({ isCourse, search, category, page, pageSize, status }) {
  const conditions = [];
  const params = [];

  if (isCourse === true || isCourse === false) {
    conditions.push('is_course = ?');
    params.push(isCourse ? 1 : 0);
  }

  if (search && search.trim() !== '') {
    conditions.push('(name LIKE ? OR short_name LIKE ?)');
    const like = '%' + search.trim() + '%';
    params.push(like, like);
  }

  if (category && category.trim() !== '') {
    conditions.push('category = ?');
    params.push(category.trim());
  }

  if (status === 0 || status === 1) {
    conditions.push('status = ?');
    params.push(status);
  }

  const where = conditions.length > 0 ? ' WHERE ' + conditions.join(' AND ') : '';

  // 总数 (不带 LIMIT/OFFSET)
  const [countRows] = await getPool().query(
    'SELECT COUNT(*) AS total FROM products' + where,
    params
  );
  const total = countRows[0].total;

  // 数据 (带 LIMIT/OFFSET + 排序)
  const offset = (page - 1) * pageSize;
  const [rows] = await getPool().query(
    'SELECT * FROM products' + where + ' ORDER BY created_at DESC LIMIT ? OFFSET ?',
    [...params, pageSize, offset]
  );

  const products = rows.map(row => ({
    id: row.id,
    name: row.name,
    shortName: row.short_name,
    category: row.category,
    price: row.price,
    pricingTiers: row.pricing_tiers ? JSON.parse(row.pricing_tiers) : null,
    description: row.description,
    version: row.version,
    platform: row.platform,
    features: row.features ? JSON.parse(row.features) : [],
    icon: row.icon,
    featured: row.featured === 1,
    downloadUrl: row.download_url,
    externalLink: row.external_link === 1,
    detailPage: row.detail_page,
    image: row.image,
    imageDarkBg: row.image_dark_bg === 1,
    isCourse: row.is_course === 1,
    isSharedCode: row.is_shared_code === 1,
    repoUrls: parseRepoUrls(row.repo_urls),
    tags: parseTagsJson(row.tags),
    status: mapProductStatus(row.status),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }));

  return {
    products,
    total,
    page,
    pageSize,
    totalPages: Math.ceil(total / pageSize) || 1
  };
}

async function getProduct(id) {
  const [rows] = await getPool().query("SELECT * FROM products WHERE id = ?", [id]);
  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    id: row.id,
    name: row.name,
    shortName: row.short_name,
    category: row.category,
    price: row.price,
    pricingTiers: row.pricing_tiers ? JSON.parse(row.pricing_tiers) : null,
    description: row.description,
    version: row.version,
    platform: row.platform,
    features: row.features ? JSON.parse(row.features) : [],
    icon: row.icon,
    featured: row.featured === 1,
    downloadUrl: row.download_url,
    externalLink: row.external_link === 1,
    detailPage: row.detail_page,
    image: row.image,
    imageDarkBg: row.image_dark_bg === 1,
    isCourse: row.is_course === 1,
    isSharedCode: row.is_shared_code === 1,
    repoUrls: parseRepoUrls(row.repo_urls),
    tags: parseTagsJson(row.tags),
    status: mapProductStatus(row.status),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

async function getProductByShortName(shortName) {
  const [rows] = await getPool().query("SELECT * FROM products WHERE short_name = ?", [shortName]);
  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    id: row.id,
    name: row.name,
    shortName: row.short_name,
    category: row.category,
    price: row.price,
    pricingTiers: row.pricing_tiers ? JSON.parse(row.pricing_tiers) : null,
    description: row.description,
    version: row.version,
    platform: row.platform,
    features: row.features ? JSON.parse(row.features) : [],
    icon: row.icon,
    featured: row.featured === 1,
    downloadUrl: row.download_url,
    externalLink: row.external_link === 1,
    detailPage: row.detail_page,
    image: row.image,
    imageDarkBg: row.image_dark_bg === 1,
    isCourse: row.is_course === 1,
    isSharedCode: row.is_shared_code === 1,
    repoUrls: parseRepoUrls(row.repo_urls),
    tags: parseTagsJson(row.tags),
    status: mapProductStatus(row.status),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

async function createProduct(product) {
  const isCourseVal = (product.isCourse === true || product.isCourse === 1) ? 1 : 0;
  const isSharedCodeVal = (product.isSharedCode === true || product.isSharedCode === 1) ? 1 : 0;
  // status：0 = 草稿（前台不可见），1 = 已上架。
  // 只有 MCP 建草稿时会显式传 0；后台表单不传 → 默认 1，保持「后台建完即上架」的现状。
  const statusVal = (product.status === 0 || product.status === 'draft') ? 0 : 1;
  // 产品配图会被拼进首页 hero 的 CSS url() 和各处 <img src="...">，
  // 写入前先过一遍地址白名单（规则见 lib/settings-policy.js）。
  const image = product.image === undefined || product.image === null
    ? ''
    : assertSafeImageUrl(product.image, { field: '产品配图地址' });
  const [result] = await getPool().query(
    `INSERT INTO products (name, short_name, category, price, pricing_tiers, description, version, platform, features, icon, featured, download_url, external_link, detail_page, image, image_dark_bg, is_course, is_shared_code, repo_urls, status, tags)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [product.name, product.shortName || '', product.category, product.price, JSON.stringify(product.pricingTiers), product.description,
     product.version, product.platform, JSON.stringify(product.features), product.icon, product.featured ? 1 : 0,
     product.downloadUrl, product.externalLink ? 1 : 0, product.detailPage, image, product.imageDarkBg ? 1 : 0, isCourseVal, isSharedCodeVal,
     JSON.stringify(product.repoUrls || []), statusVal,
     // tags 是 JSON 数组（元素为标签 slug）；没传就留 NULL，不写死成 []。
     product.tags !== undefined ? serializeTags(product.tags) : null]
  );
  const insertId = result.insertId;
  if (Array.isArray(product.courseLinks) && product.courseLinks.length > 0) {
    await setProductLinks(insertId, product.courseLinks);
  }
  return getProduct(insertId);
}

async function updateProduct(id, product) {
  const isCourseVal = (product.isCourse === true || product.isCourse === 1) ? 1 : 0;
  const isSharedCodeVal = (product.isSharedCode === true || product.isSharedCode === 1) ? 1 : 0;
  // 只在本轮确实带了 image 时才校验：updateProduct 是「全列覆盖」写法，
  // 别的调用方（例如只更新详情页路径）根本不带这个字段，不该被拦下。
  const image = product.image === undefined || product.image === null
    ? product.image
    : assertSafeImageUrl(product.image, { field: '产品配图地址' });
  // tags 列的写入策略：
  //   - 调用方**没带** tags → 这一列不参与 UPDATE，原值保持不变；
  //   - 调用方带了 tags（哪怕是空数组 []）→ 覆盖成新值（[] = 清空标签）。
  // 之所以不跟其它列一起「一律覆盖」，是因为其它列都是全列覆盖的旧约定，
  // 而标签是后来加的：老调用方（MCP、后台表单）不会带 tags 字段，
  // 一旦被写成 NULL 就等于把管理员在桌面端配好的标签悄悄抹掉了。
  const sets = [
    'name=?', 'short_name=?', 'category=?', 'price=?', 'pricing_tiers=?', 'description=?',
    'version=?', 'platform=?', 'features=?', 'icon=?', 'featured=?', 'download_url=?',
    'external_link=?', 'detail_page=?', 'image=?', 'image_dark_bg=?', 'is_course=?',
    'is_shared_code=?', 'repo_urls=?'
  ];
  const values = [
    product.name, product.shortName || '', product.category, product.price, JSON.stringify(product.pricingTiers), product.description,
    product.version, product.platform, JSON.stringify(product.features), product.icon, product.featured ? 1 : 0,
    product.downloadUrl, product.externalLink ? 1 : 0, product.detailPage, image, product.imageDarkBg ? 1 : 0, isCourseVal, isSharedCodeVal,
    JSON.stringify(product.repoUrls || [])
  ];
  if (product.tags !== undefined) {
    sets.push('tags=?');
    values.push(serializeTags(product.tags));
  }
  values.push(id);
  await getPool().query(
    'UPDATE products SET ' + sets.join(', ') + ' WHERE id=?',
    values
  );
  if (Array.isArray(product.courseLinks)) {
    await setProductLinks(id, product.courseLinks);
  }
  return getProduct(id);
}

async function deleteProduct(id) {
  await getPool().query("DELETE FROM products WHERE id = ?", [id]);
  return { success: true };
}

/**
 * 上架 / 下架产品（草稿 ↔ 已上架）。
 *
 * 刻意做成**独立于 updateProduct 的单列更新**：
 * updateProduct 是「全列覆盖」写法，任何没显式带上 status 的更新都会把
 * 状态写坏。拆成独立函数后，只有明确调用它才会动上架状态。
 *
 * @param {number} id     产品 id
 * @param {boolean} published  true = 上架，false = 下架（转草稿）
 */
async function setProductStatus(id, published) {
  const statusVal = published ? 1 : 0;
  const [result] = await getPool().query(
    'UPDATE products SET status = ? WHERE id = ?',
    [statusVal, id]
  );
  return { affectedRows: result.affectedRows };
}

async function getProductLinks(productId) {
  const [rows] = await getPool().query(
    'SELECT id, platform, url, sort_order FROM product_links WHERE product_id = ? ORDER BY sort_order ASC, id ASC',
    [productId]
  );
  return rows.map(r => ({
    id: r.id,
    platform: r.platform,
    url: r.url,
    sortOrder: r.sort_order
  }));
}

async function setProductLinks(productId, links) {
  const conn = await getPool().getConnection();
  try {
    await conn.beginTransaction();
    await conn.query('DELETE FROM product_links WHERE product_id = ?', [productId]);
    if (links && links.length > 0) {
      const values = links.map((link, i) => [productId, link.platform, link.url, i]);
      await conn.query(
        'INSERT INTO product_links (product_id, platform, url, sort_order) VALUES ?',
        [values]
      );
    }
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

async function getProductWithLinks(productId) {
  const [rows] = await getPool().query('SELECT * FROM products WHERE id = ?', [productId]);
  if (rows.length === 0) return null;
  const product = rows[0];
  const links = await getProductLinks(productId);
  return {
    id: product.id,
    name: product.name,
    shortName: product.short_name,
    category: product.category,
    price: product.price,
    pricingTiers: product.pricing_tiers ? JSON.parse(product.pricing_tiers) : null,
    description: product.description,
    version: product.version,
    platform: product.platform,
    features: product.features ? JSON.parse(product.features) : [],
    icon: product.icon,
    featured: product.featured === 1,
    downloadUrl: product.download_url,
    externalLink: product.external_link === 1,
    detailPage: product.detail_page,
    image: product.image,
    imageDarkBg: product.image_dark_bg === 1,
    isCourse: product.is_course === 1,
    repoUrls: parseRepoUrls(product.repo_urls),
    tags: parseTagsJson(product.tags),
    status: mapProductStatus(product.status),
    courseLinks: links,
    createdAt: product.created_at,
    updatedAt: product.updated_at
  };
}

async function searchProducts(keyword) {
  // Escape LIKE special characters AND declare ESCAPE clause so MySQL honors the backslash
  // 修复 S17：没有 ESCAPE 子句时 MySQL 默认不识别 backslash 转义，前面 escape 形同虚设
  const escapedKeyword = String(keyword).replace(/[%_\\]/g, '\\$&');
  const [rows] = await getPool().query(
    "SELECT * FROM products WHERE name LIKE ? ESCAPE '\\\\' OR description LIKE ? ESCAPE '\\\\' ORDER BY id DESC",
    [`%${escapedKeyword}%`, `%${escapedKeyword}%`]
  );
  return rows.map(row => ({
    id: row.id, name: row.name, category: row.category, price: row.price,
    pricingTiers: row.pricing_tiers ? JSON.parse(row.pricing_tiers) : null,
    description: row.description, version: row.version, platform: row.platform,
    features: row.features ? JSON.parse(row.features) : [], icon: row.icon,
    featured: row.featured === 1, downloadUrl: row.download_url, externalLink: row.external_link === 1,
    detailPage: row.detail_page, image: row.image, imageDarkBg: row.image_dark_bg === 1,
    isCourse: row.is_course === 1, isSharedCode: row.is_shared_code === 1, repoUrls: parseRepoUrls(row.repo_urls),
    tags: parseTagsJson(row.tags),
    createdAt: row.created_at, updatedAt: row.updated_at
  }));
}

// 添加产品（别名）
async function addProduct(product) {
  return createProduct(product);
}

module.exports = {
  getAllProducts,
  getProductsPaginated,
  getProduct,
  getProductByShortName,
  createProduct,
  updateProduct,
  deleteProduct,
  setProductStatus,
  getProductLinks,
  setProductLinks,
  getProductWithLinks,
  addProduct,
  searchProducts
};
