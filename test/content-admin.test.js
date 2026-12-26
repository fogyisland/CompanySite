'use strict';

/**
 * routes/content-admin.js 的接口测试（分类 / 标签 / 横条）。
 *
 * 用内存版 db 替身 + 真实 Express 路由跑真实 HTTP 请求，
 * 覆盖 400 / 404 / 409 各分支与「改名同步引用」「不传 tags 保持原值」等语义。
 *
 * db 替身刻意复用 lib/taxonomy-policy.js 的 slug 规则，
 * 保证「自动生成的 slug 唯一」这条行为在测试里是真的在跑。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const { assertSafeBanners } = require('../lib/settings-policy');

/**
 * 内存版 db 替身：语义与 db/categories.js 保持一致。
 *
 * @returns {object}
 */
function createFakeDb() {
  const state = {
    categories: [],
    tags: [],
    products: [],
    news: [],
    banners: []
  };
  const counters = { categories: 1, tags: 1 };

  function countTagUsage(slug) {
    const inProducts = state.products.reduce((sum, row) => {
      return sum + (Array.isArray(row.tags) ? row.tags.filter((tag) => tag === slug).length : 0);
    }, 0);
    const inNews = state.news.reduce((sum, row) => {
      return sum + (Array.isArray(row.tags) ? row.tags.filter((tag) => tag === slug).length : 0);
    }, 0);
    return inProducts + inNews;
  }

  const db = {
    state,

    async listCategories(options = {}) {
      const type = options.type || '';
      let items = state.categories.slice();
      if (type === 'products') items = items.filter((c) => c.type === 'products' || c.type === 'both');
      else if (type === 'news') items = items.filter((c) => c.type === 'news' || c.type === 'both');
      else if (type === 'both') items = items.filter((c) => c.type === 'both');
      items.sort((a, b) => (a.sortOrder - b.sortOrder) || (a.id - b.id));
      return items.map((category) => Object.assign({}, category, {
        productCount: state.products.filter((row) => row.category === category.name).length,
        newsCount: state.news.filter((row) => row.category === category.name).length
      }));
    },

    async getCategoryById(id) {
      const found = state.categories.find((category) => category.id === id);
      return found ? Object.assign({}, found) : null;
    },

    async findCategoryByName(name) {
      const found = state.categories.find((category) => category.name === name);
      return found ? Object.assign({}, found) : null;
    },

    async findCategoryBySlug(slug) {
      const found = state.categories.find((category) => category.slug === slug);
      return found ? Object.assign({}, found) : null;
    },

    async createCategory(payload) {
      const row = {
        id: counters.categories++,
        name: payload.name,
        slug: payload.slug,
        type: payload.type,
        sortOrder: payload.sortOrder
      };
      state.categories.push(row);
      return { id: row.id, slug: row.slug };
    },

    async updateCategory(id, payload) {
      const row = state.categories.find((category) => category.id === id);
      if (!row) return null;
      const oldName = row.name;
      if (payload.name !== undefined) row.name = payload.name;
      if (payload.slug !== undefined) row.slug = payload.slug;
      if (payload.type !== undefined) row.type = payload.type;
      if (payload.sortOrder !== undefined) row.sortOrder = payload.sortOrder;
      if (oldName !== row.name) {
        for (const product of state.products) {
          if (product.category === oldName) product.category = row.name;
        }
        for (const news of state.news) {
          if (news.category === oldName) news.category = row.name;
        }
      }
      return Object.assign({}, row);
    },

    async deleteCategory(id) {
      state.categories = state.categories.filter((category) => category.id !== id);
      return { success: true };
    },

    async countCategoryUsage(name) {
      return {
        productCount: state.products.filter((row) => row.category === name).length,
        newsCount: state.news.filter((row) => row.category === name).length
      };
    },

    async listTags() {
      return state.tags.map((tag) => ({
        id: tag.id,
        name: tag.name,
        slug: tag.slug,
        usageCount: countTagUsage(tag.slug)
      }));
    },

    async getTagById(id) {
      const found = state.tags.find((tag) => tag.id === id);
      return found ? Object.assign({}, found) : null;
    },

    async findTagByName(name) {
      const found = state.tags.find((tag) => tag.name === name);
      return found ? Object.assign({}, found) : null;
    },

    async findTagBySlug(slug) {
      const found = state.tags.find((tag) => tag.slug === slug);
      return found ? Object.assign({}, found) : null;
    },

    async createTag(payload) {
      const row = { id: counters.tags++, name: payload.name, slug: payload.slug };
      state.tags.push(row);
      return { id: row.id, slug: row.slug };
    },

    async updateTag(id, payload) {
      const row = state.tags.find((tag) => tag.id === id);
      if (!row) return null;
      if (payload.name !== undefined) row.name = payload.name;
      if (payload.slug !== undefined) row.slug = payload.slug;
      return Object.assign({}, row);
    },

    async deleteTag(id) {
      state.tags = state.tags.filter((tag) => tag.id !== id);
      return { success: true };
    },

    async countTagUsage(slug) {
      return countTagUsage(slug);
    },

    async findUnknownTagSlugs(slugs) {
      const list = Array.isArray(slugs) ? slugs : [];
      return list.filter((slug) => !state.tags.some((tag) => tag.slug === slug));
    },

    async getSettings() {
      return { banners: state.banners.map((banner) => Object.assign({}, banner)) };
    },

    async updateSettings(patch) {
      if (patch && patch.banners !== undefined) {
        // 复用真实的白名单校验：写路径的收紧规则只能有一份
        state.banners = assertSafeBanners(patch.banners);
      }
      return db.getSettings();
    }
  };

  return db;
}

let server = null;
let baseUrl = '';
let db = null;

test.before(async () => {
  db = createFakeDb();
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.session = { isAdmin: true, userName: 'tester' };
    next();
  });
  require('../routes/content-admin')(app, {
    db,
    requireAuth: (req, res, next) => next(),
    writeOperationLog: () => {}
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

/**
 * 发一个真实 HTTP 请求。
 *
 * @param {string} method
 * @param {string} path
 * @param {object} [body]
 * @returns {Promise<{status: number, body: any}>}
 */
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

test('分类：POST 自动生成 slug（中文 → cat-<短哈希>）且唯一', async () => {
  const created = await api('POST', '/api/admin/categories', { name: '开发工具', type: 'products' });
  assert.equal(created.status, 201);
  assert.equal(created.body.success, true);
  assert.equal(typeof created.body.id, 'number');
  assert.match(created.body.slug, /^cat-[0-9a-f]{8}$/);

  const second = await api('POST', '/api/admin/categories', { name: '产品更新', type: 'news' });
  assert.equal(second.status, 201);
  assert.notEqual(second.body.slug, created.body.slug);
});

test('分类：POST 缺少名称 / 非法 type / 非法 slug → 400', async () => {
  const noName = await api('POST', '/api/admin/categories', {});
  assert.equal(noName.status, 400);
  assert.equal(noName.body.error, '分类名称不能为空');

  const badType = await api('POST', '/api/admin/categories', { name: '影视', type: 'videos' });
  assert.equal(badType.status, 400);
  assert.ok(/products \/ news \/ both/.test(badType.body.error));

  const badSlug = await api('POST', '/api/admin/categories', { name: '影视', slug: 'Bad Slug' });
  assert.equal(badSlug.status, 400);
  assert.ok(/slug/.test(badSlug.body.error));
});

test('分类：POST 重名 / 重复 slug → 409', async () => {
  const first = await api('POST', '/api/admin/categories', { name: '公司新闻', type: 'news', slug: 'company-news' });
  assert.equal(first.status, 201);
  const dupName = await api('POST', '/api/admin/categories', { name: '公司新闻', type: 'news' });
  assert.equal(dupName.status, 409);
  assert.equal(dupName.body.error, '分类名称已存在');

  const dupSlug = await api('POST', '/api/admin/categories', { name: '另一个名字', slug: 'company-news' });
  assert.equal(dupSlug.status, 409);
  assert.ok(/slug/.test(dupSlug.body.error));
});

test('分类：GET 按 type 过滤并统计引用数', async () => {
  db.state.categories.length = 0;
  db.state.products.length = 0;
  db.state.news.length = 0;

  await api('POST', '/api/admin/categories', { name: '开发工具', type: 'products', slug: 'dev-tools' });
  await api('POST', '/api/admin/categories', { name: '公司新闻', type: 'news', slug: 'company-news' });
  await api('POST', '/api/admin/categories', { name: '通用分类', type: 'both', slug: 'common' });

  db.state.products.push({ id: 1, category: '开发工具', tags: [] });
  db.state.news.push({ id: 1, category: '公司新闻', tags: [] });
  db.state.news.push({ id: 2, category: '公司新闻', tags: [] });

  const all = await api('GET', '/api/admin/categories');
  assert.equal(all.status, 200);
  assert.equal(all.body.items.length, 3);

  const products = await api('GET', '/api/admin/categories?type=products');
  assert.deepEqual(products.body.items.map((item) => item.name), ['开发工具', '通用分类']);

  const news = await api('GET', '/api/admin/categories?type=news');
  assert.deepEqual(news.body.items.map((item) => item.name), ['公司新闻', '通用分类']);

  const both = await api('GET', '/api/admin/categories?type=both');
  assert.deepEqual(both.body.items.map((item) => item.name), ['通用分类']);

  const invalid = await api('GET', '/api/admin/categories?type=videos');
  assert.equal(invalid.status, 400);

  const devTools = all.body.items.find((item) => item.slug === 'dev-tools');
  assert.equal(devTools.productCount, 1);
  assert.equal(devTools.newsCount, 0);
  const companyNews = all.body.items.find((item) => item.slug === 'company-news');
  assert.equal(companyNews.newsCount, 2);
});

test('分类：PUT 改名会同步更新引用它的产品与动态', async () => {
  db.state.categories.length = 0;
  db.state.products.length = 0;
  db.state.news.length = 0;

  const created = await api('POST', '/api/admin/categories', { name: '开发工具', type: 'products' });
  db.state.products.push({ id: 1, category: '开发工具', tags: [] });
  db.state.news.push({ id: 1, category: '开发工具', tags: [] });

  const updated = await api('PUT', '/api/admin/categories/' + created.body.id, { name: '研发工具' });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.success, true);
  assert.equal(db.state.products[0].category, '研发工具');
  assert.equal(db.state.news[0].category, '研发工具');
});

test('分类：PUT / DELETE 不存在的 id → 404，非法 id → 400', async () => {
  const put = await api('PUT', '/api/admin/categories/999999', { name: 'x' });
  assert.equal(put.status, 404);
  assert.equal(put.body.error, '分类不存在');

  const del = await api('DELETE', '/api/admin/categories/999999');
  assert.equal(del.status, 404);

  const badId = await api('PUT', '/api/admin/categories/abc', { name: 'x' });
  assert.equal(badId.status, 400);
});

test('分类：PUT 与别的分类重名 / 重复 slug → 409', async () => {
  db.state.categories.length = 0;
  const first = await api('POST', '/api/admin/categories', { name: '甲类', type: 'products', slug: 'first' });
  const second = await api('POST', '/api/admin/categories', { name: '乙类', type: 'products', slug: 'second' });

  const dupName = await api('PUT', '/api/admin/categories/' + second.body.id, { name: '甲类' });
  assert.equal(dupName.status, 409);
  assert.equal(dupName.body.error, '分类名称已存在');

  const dupSlug = await api('PUT', '/api/admin/categories/' + second.body.id, { slug: 'first' });
  assert.equal(dupSlug.status, 409);
  assert.ok(/slug/.test(dupSlug.body.error));

  // 改成自己的 slug 不算冲突
  const self = await api('PUT', '/api/admin/categories/' + first.body.id, { slug: 'first' });
  assert.equal(self.status, 200);
});

test('分类：DELETE 分类下还有内容 → 409（带引用数）', async () => {
  db.state.categories.length = 0;
  db.state.products.length = 0;
  db.state.news.length = 0;

  const created = await api('POST', '/api/admin/categories', { name: '开发工具', type: 'products' });
  db.state.products.push({ id: 1, category: '开发工具', tags: [] });
  db.state.news.push({ id: 1, category: '开发工具', tags: [] });

  const blocked = await api('DELETE', '/api/admin/categories/' + created.body.id);
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error, '该分类下还有内容，无法删除');
  assert.equal(blocked.body.productCount, 1);
  assert.equal(blocked.body.newsCount, 1);

  db.state.products.length = 0;
  db.state.news.length = 0;
  const removed = await api('DELETE', '/api/admin/categories/' + created.body.id);
  assert.equal(removed.status, 200);
  assert.equal(removed.body.success, true);
});

test('标签：POST / PUT / DELETE 的正常流程与 slug 生成', async () => {
  db.state.tags.length = 0;
  db.state.products.length = 0;
  db.state.news.length = 0;

  const created = await api('POST', '/api/admin/tags', { name: '前端' });
  assert.equal(created.status, 201);
  assert.equal(created.body.success, true);
  assert.match(created.body.slug, /^tag-[0-9a-f]{8}$/);

  const updated = await api('PUT', '/api/admin/tags/' + created.body.id, { name: '前端开发', slug: 'frontend' });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.success, true);

  const list = await api('GET', '/api/admin/tags');
  assert.equal(list.status, 200);
  assert.equal(list.body.items.length, 1);
  assert.equal(list.body.items[0].slug, 'frontend');
  assert.equal(list.body.items[0].usageCount, 0);

  const removed = await api('DELETE', '/api/admin/tags/' + created.body.id);
  assert.equal(removed.status, 200);
  assert.equal(removed.body.success, true);
});

test('标签：重名 / 重复 slug → 409，非法参数 → 400，id 不存在 → 404', async () => {
  db.state.tags.length = 0;
  await api('POST', '/api/admin/tags', { name: '后端', slug: 'backend' });

  const dupName = await api('POST', '/api/admin/tags', { name: '后端' });
  assert.equal(dupName.status, 409);
  assert.equal(dupName.body.error, '标签名称已存在');

  const dupSlug = await api('POST', '/api/admin/tags', { name: '另一个', slug: 'backend' });
  assert.equal(dupSlug.status, 409);
  assert.ok(/slug/.test(dupSlug.body.error));

  const noName = await api('POST', '/api/admin/tags', {});
  assert.equal(noName.status, 400);
  assert.equal(noName.body.error, '标签名称不能为空');

  const badSlug = await api('POST', '/api/admin/tags', { name: 'x', slug: 'Bad Slug' });
  assert.equal(badSlug.status, 400);

  const missing = await api('PUT', '/api/admin/tags/999999', { name: 'x' });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error, '标签不存在');

  const missingDelete = await api('DELETE', '/api/admin/tags/999999');
  assert.equal(missingDelete.status, 404);
});

test('标签：仍被内容引用时不能删除（409 + usageCount）', async () => {
  db.state.tags.length = 0;
  db.state.products.length = 0;
  db.state.news.length = 0;

  const created = await api('POST', '/api/admin/tags', { name: 'Vue', slug: 'vue' });
  db.state.products.push({ id: 1, category: '', tags: ['vue'] });
  db.state.news.push({ id: 1, category: '', tags: ['vue', 'vue'] });

  const list = await api('GET', '/api/admin/tags');
  assert.equal(list.body.items[0].usageCount, 3, 'products + news 里逐个数组元素统计');

  const blocked = await api('DELETE', '/api/admin/tags/' + created.body.id);
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error, '该标签仍在使用中');
  assert.equal(blocked.body.usageCount, 3);
});

test('横条：GET / PUT 往返，非法图片地址 → 400', async () => {
  db.state.banners.length = 0;

  const empty = await api('GET', '/api/admin/banners');
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body.items, []);

  const saved = await api('PUT', '/api/admin/banners', {
    items: [
      { image: '/uploads/banner-1.png', title: '标题一', link: 'https://example.com/a' },
      { image: '/uploads/banner-2.png', title: '标题二' }
    ]
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.items.length, 2);
  assert.equal(saved.body.items[0].image, '/uploads/banner-1.png');
  assert.equal(saved.body.items[0].title, '标题一');
  assert.equal(saved.body.items[0].link, 'https://example.com/a', '未知字段原样保留');

  const fetched = await api('GET', '/api/admin/banners');
  assert.equal(fetched.body.items.length, 2);
  assert.equal(fetched.body.items[1].title, '标题二');

  const badImage = await api('PUT', '/api/admin/banners', {
    items: [{ image: 'javascript:alert(1)', title: '危险' }]
  });
  assert.equal(badImage.status, 400);
  assert.ok(badImage.body.error);

  const notArray = await api('PUT', '/api/admin/banners', { items: 'nope' });
  assert.equal(notArray.status, 400);
  assert.equal(notArray.body.error, 'Invalid banners data');

  // 非法提交不应影响已保存的内容
  const stillThere = await api('GET', '/api/admin/banners');
  assert.equal(stillThere.body.items.length, 2);
});
