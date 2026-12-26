'use strict';

/**
 * 产品 / 动态的 tags 字段测试。
 *
 * 两部分：
 *   A. 路由层（routes/products.js）：未知 slug 被拒、不传 tags 保持原值、
 *      传空数组清空、读接口一律返回数组。
 *   B. 数据层（db/products.js / db/news.js）：用假连接池检查真实 SQL ——
 *      不带 tags 时 UPDATE 里**根本没有 tags 这一列**（原值保持不变），
 *      带 tags 时才写入。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const { setPool } = require('../db/pool');
const dbProducts = require('../db/products');
const dbNews = require('../db/news');

// ===========================================================================
// A. 路由层
// ===========================================================================

/**
 * 内存版 db 替身（只实现 routes/products.js 用到的那几个方法）。
 *
 * tags 的写入语义刻意与真实 db 层一致：**没带 tags 就不动原值**。
 */
function createFakeContentDb() {
  const state = {
    products: [],
    news: [],
    tags: [],
    nextProductId: 1,
    nextNewsId: 1
  };

  function sameId(left, right) {
    return String(left) === String(right);
  }

  const db = {
    state,

    async findUnknownTagSlugs(slugs) {
      const list = Array.isArray(slugs) ? slugs : [];
      return list.filter((slug) => !state.tags.some((tag) => tag.slug === slug));
    },

    async getProductsPaginated() {
      return {
        products: state.products.map((product) => Object.assign({}, product)),
        total: state.products.length,
        page: 1,
        pageSize: 50,
        totalPages: 1
      };
    },

    async getProduct(id) {
      const found = state.products.find((product) => sameId(product.id, id));
      return found ? Object.assign({}, found) : null;
    },

    async getProductLinks() {
      return [];
    },

    async addProduct(product) {
      const row = Object.assign({
        id: state.nextProductId++,
        name: product.name,
        shortName: product.shortName,
        category: product.category,
        price: product.price,
        status: 'published',
        tags: []
      }, product.tags !== undefined ? { tags: product.tags.slice() } : {});
      state.products.push(row);
      return Object.assign({}, row);
    },

    async updateProduct(id, patch) {
      const row = state.products.find((product) => sameId(product.id, id));
      if (!row) return null;
      // tags：没带就不动（真实 db 层同样不写这一列）
      if (patch.tags !== undefined) row.tags = patch.tags.slice();
      if (patch.name !== undefined) row.name = patch.name;
      if (patch.category !== undefined) row.category = patch.category;
      if (patch.price !== undefined) row.price = patch.price;
      return Object.assign({}, row);
    },

    async getAllNews() {
      return state.news.map((news) => Object.assign({}, news));
    },

    async getNews(id) {
      const found = state.news.find((news) => sameId(news.id, id));
      return found ? Object.assign({}, found) : null;
    },

    async createNews(data) {
      const row = {
        id: state.nextNewsId++,
        title: data.title,
        slug: data.slug,
        excerpt: data.excerpt,
        content_html: data.contentHtml,
        cover_image: data.coverImage,
        category: data.category,
        is_pinned: data.isPinned ? 1 : 0,
        sort_order: data.sortOrder,
        tags: data.tags !== undefined ? data.tags.slice() : []
      };
      state.news.push(row);
      return { id: row.id };
    },

    async updateNews(id, data) {
      const row = state.news.find((news) => sameId(news.id, id));
      if (!row) return { ok: false };
      // tags：没带就不动（真实 db 层同样不写这一列）
      if (data.tags !== undefined) row.tags = data.tags.slice();
      row.title = data.title;
      row.slug = data.slug;
      return { ok: true };
    },

    addOperationLog() {}
  };

  return db;
}

let server = null;
let baseUrl = '';
let db = null;

test.before(async () => {
  db = createFakeContentDb();
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.session = { isAdmin: true, userName: 'tester' };
    next();
  });
  require('../routes/products')(app, {
    db,
    requireAuth: (req, res, next) => next(),
    checkPublicEndpointRateLimit: (req, res, next) => next(),
    writeOperationLog: () => {},
    uploadProductImage: { single: () => (req, res, next) => next() },
    docImageUpload: { single: () => (req, res, next) => next() },
    multerErrorResponder: () => (err, req, res, next) => next(err)
  });
  server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  baseUrl = 'http://127.0.0.1:' + server.address().port;
});

test.after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
    server = null;
  }
});

async function api(method, path, body) {
  const options = { method, headers: {} };
  if (body !== undefined) {
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  const response = await fetch(baseUrl + path, options);
  const text = await response.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch (err) {
    parsed = text;
  }
  return { status: response.status, body: parsed };
}

/** 一个完整的产品载荷（后端要求 price 等必填字段齐全）。 */
function productPayload(extra) {
  return Object.assign({
    name: '测试产品',
    shortName: 'test-product',
    category: '开发工具',
    price: 99,
    description: '描述',
    version: '1.0.0',
    platform: 'Windows',
    features: [],
    icon: 'software',
    featured: false,
    downloadUrl: '',
    externalLink: false,
    detailPage: '',
    image: '',
    imageDarkBg: false,
    isCourse: false,
    isSharedCode: false
  }, extra || {});
}

test('产品：未知标签 slug 被拒（400 + unknown 列表）', async () => {
  db.state.products.length = 0;
  db.state.tags.length = 0;
  db.state.tags.push({ id: 1, name: '已知', slug: 'known' });
  db.state.products.push({ id: 1, name: '测试产品', category: '开发工具', price: 99, tags: ['known'] });

  const rejected = await api('PUT', '/api/products/1', productPayload({ tags: ['known', 'nope'] }));
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.error, '存在未知标签');
  assert.deepEqual(rejected.body.unknown, ['nope']);
  assert.deepEqual(db.state.products[0].tags, ['known'], '校验失败时不应改动原值');
});

test('产品：tags 不是数组 → 400', async () => {
  db.state.products.length = 0;
  db.state.products.push({ id: 1, name: '测试产品', category: '开发工具', price: 99, tags: [] });

  const rejected = await api('PUT', '/api/products/1', productPayload({ tags: 'known' }));
  assert.equal(rejected.status, 400);
  assert.ok(/tags/.test(rejected.body.error));
});

test('产品：不传 tags 时保持原值不变，传数组时覆盖，传 [] 时清空', async () => {
  db.state.products.length = 0;
  db.state.tags.length = 0;
  db.state.tags.push({ id: 1, name: '前端', slug: 'frontend' });
  db.state.tags.push({ id: 2, name: '后端', slug: 'backend' });
  db.state.products.push({ id: 1, name: '测试产品', category: '开发工具', price: 99, tags: ['frontend'] });

  const noTags = await api('PUT', '/api/products/1', productPayload());
  assert.equal(noTags.status, 200);
  assert.deepEqual(db.state.products[0].tags, ['frontend'], '不传 tags → 原值保持不变');

  const withTags = await api('PUT', '/api/products/1', productPayload({ tags: ['backend'] }));
  assert.equal(withTags.status, 200);
  assert.deepEqual(db.state.products[0].tags, ['backend']);

  const cleared = await api('PUT', '/api/products/1', productPayload({ tags: [] }));
  assert.equal(cleared.status, 200);
  assert.deepEqual(db.state.products[0].tags, [], '空数组 = 清空');
});

test('产品：后台列表与详情都带 tags 数组（无标签时是空数组）', async () => {
  db.state.products.length = 0;
  db.state.products.push({ id: 1, name: '甲', category: '开发工具', price: 1, tags: ['frontend'] });
  db.state.products.push({ id: 2, name: '乙', category: '开发工具', price: 2, tags: [] });

  const list = await api('GET', '/api/admin/products');
  assert.equal(list.status, 200);
  assert.equal(list.body.products.length, 2);
  assert.deepEqual(list.body.products[0].tags, ['frontend']);
  assert.deepEqual(list.body.products[1].tags, []);

  const detail = await api('GET', '/api/admin/products/2');
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.body.tags, []);
});

test('动态：新建 / 更新接受 tags，未知 slug 被拒', async () => {
  db.state.news.length = 0;
  db.state.tags.length = 0;
  db.state.tags.push({ id: 1, name: '前端', slug: 'frontend' });

  const created = await api('POST', '/api/admin/news', {
    title: '新动态',
    slug: 'new-news',
    excerpt: '摘要',
    content_html: '<p>正文</p>',
    category: '公司新闻',
    tags: ['frontend']
  });
  assert.equal(created.status, 200);
  assert.equal(typeof created.body.id, 'number');
  assert.deepEqual(created.body.tags, ['frontend']);
  assert.deepEqual(db.state.news[0].tags, ['frontend']);

  const rejected = await api('POST', '/api/admin/news', {
    title: '另一个动态',
    slug: 'another-news',
    tags: ['ghost']
  });
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.error, '存在未知标签');
  assert.deepEqual(rejected.body.unknown, ['ghost']);

  const updated = await api('PUT', '/api/admin/news/' + created.body.id, {
    title: '新动态',
    slug: 'new-news',
    tags: []
  });
  assert.equal(updated.status, 200);
  assert.deepEqual(updated.body.tags, []);
  assert.deepEqual(db.state.news[0].tags, [], '空数组 = 清空');
});

test('动态：不传 tags 时保持原值不变', async () => {
  db.state.news.length = 0;
  db.state.news.push({ id: 7, title: '旧动态', slug: 'old-news', category: '公司新闻', tags: ['frontend'] });

  const updated = await api('PUT', '/api/admin/news/7', { title: '旧动态', slug: 'old-news' });
  assert.equal(updated.status, 200);
  assert.deepEqual(db.state.news[0].tags, ['frontend']);
  assert.deepEqual(updated.body.tags, ['frontend']);
});

test('动态：后台列表与详情都带 tags 数组', async () => {
  db.state.news.length = 0;
  db.state.news.push({ id: 1, title: '甲', slug: 'a', category: '公司新闻', tags: ['frontend'] });
  db.state.news.push({ id: 2, title: '乙', slug: 'b', category: '公司新闻', tags: [] });

  const list = await api('GET', '/api/admin/news');
  assert.equal(list.status, 200);
  assert.equal(list.body.length, 2);
  assert.deepEqual(list.body[0].tags, ['frontend']);
  assert.deepEqual(list.body[1].tags, []);

  const detail = await api('GET', '/api/admin/news/2');
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.body.tags, []);
});

// ===========================================================================
// B. 数据层（真实 SQL）
// ===========================================================================

/**
 * 假连接池：记录所有查询，按 SQL 形状返回预置结果。
 *
 * @param {Array<{match: RegExp, rows: any[]}>} rules
 */
function createFakePool(rules) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      for (const rule of rules) {
        if (rule.match.test(sql)) return [rule.rows, []];
      }
      return [[], []];
    },
    async getConnection() {
      return {
        async beginTransaction() {},
        async commit() {},
        async rollback() {},
        async query(sql, params) {
          calls.push({ sql, params });
          return [[], []];
        },
        release() {}
      };
    }
  };
}

test('db/products.js：updateProduct 不带 tags 时 UPDATE 不含 tags 列', async () => {
  const pool = createFakePool([]);
  setPool(pool);

  await dbProducts.updateProduct(7, { name: '产品', shortName: 'p7', category: '开发工具', price: 10 });

  const updateCall = pool.calls.find((call) => /UPDATE products/i.test(call.sql));
  assert.ok(updateCall, '应当发出一次 UPDATE products');
  assert.ok(!/tags\s*=/i.test(updateCall.sql), '不带 tags 时不能写 tags 列，否则会清空既有标签');

  const product = await dbProducts.getProduct(7);
  assert.equal(product, null, '假连接池没有 SELECT 结果');
});

test('db/products.js：updateProduct 带 tags 时写入 JSON 数组', async () => {
  const pool = createFakePool([]);
  setPool(pool);

  await dbProducts.updateProduct(7, {
    name: '产品',
    shortName: 'p7',
    category: '开发工具',
    price: 10,
    tags: ['frontend', 'backend']
  });

  const updateCall = pool.calls.find((call) => /UPDATE products/i.test(call.sql));
  assert.ok(/tags=\?/i.test(updateCall.sql));
  assert.equal(updateCall.params[updateCall.params.length - 2], '["frontend","backend"]');
});

test('db/news.js：updateNews 不带 tags 时不写 tags 列，带 tags 时写入', async () => {
  const withoutTags = createFakePool([]);
  setPool(withoutTags);
  await dbNews.updateNews(3, {
    title: '标题',
    slug: 'slug-3',
    excerpt: '摘要',
    contentHtml: '<p>正文</p>',
    coverImage: '',
    category: '公司新闻',
    isPinned: false,
    sortOrder: 0
  });
  const firstCall = withoutTags.calls.find((call) => /UPDATE news/i.test(call.sql));
  assert.ok(firstCall);
  assert.ok(!/tags\s*=/i.test(firstCall.sql), '不带 tags 时不能写 tags 列');

  const withTags = createFakePool([]);
  setPool(withTags);
  await dbNews.updateNews(3, {
    title: '标题',
    slug: 'slug-3',
    excerpt: '摘要',
    contentHtml: '<p>正文</p>',
    coverImage: '',
    category: '公司新闻',
    isPinned: false,
    sortOrder: 0,
    tags: ['frontend']
  });
  const secondCall = withTags.calls.find((call) => /UPDATE news/i.test(call.sql));
  assert.ok(/tags\s*=\s*\?/i.test(secondCall.sql));
  assert.equal(secondCall.params[secondCall.params.length - 2], '["frontend"]');
});

test('db/news.js：读取时把 tags 列归一化成数组，坏数据降级成空数组', async () => {
  const pool = createFakePool([
    { match: /FROM news ORDER BY/i, rows: [
      { id: 1, title: '甲', slug: 'a', tags: '["frontend","backend"]' },
      { id: 2, title: '乙', slug: 'b', tags: 'not-json' },
      { id: 3, title: '丙', slug: 'c', tags: null }
    ] }
  ]);
  setPool(pool);

  const rows = await dbNews.getAllNews();
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0].tags, ['frontend', 'backend']);
  assert.deepEqual(rows[1].tags, [], '坏 JSON 降级成空数组，不能抛异常');
  assert.deepEqual(rows[2].tags, []);
});
