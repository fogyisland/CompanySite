'use strict';

/**
 * lib/taxonomy-policy.js 的单元测试。
 *
 * 覆盖：
 *   - slug 生成规则（ASCII 名 / 纯中文名 / 长度截断 / 唯一性）
 *   - 分类类型、名称、排序值的归一化
 *   - tags 列的 JSON 解析容错（坏数据不能把列表打成 500）
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  TaxonomyError,
  CATEGORY_TYPES,
  DEFAULT_CATEGORY_TYPE,
  CATEGORY_NAME_MAX_LENGTH,
  TAG_NAME_MAX_LENGTH,
  buildSlug,
  isValidSlug,
  slugifyAscii,
  resolveUniqueSlug,
  normalizeCategoryType,
  normalizeCategoryName,
  normalizeTagName,
  normalizeSortOrder,
  parseTagsJson,
  serializeTags,
  normalizeTagSlugs
} = require('../lib/taxonomy-policy');

test('slugifyAscii: 非 ASCII 字符当分隔符，纯中文得到空串', () => {
  assert.equal(slugifyAscii('Dev Tools'), 'dev-tools');
  assert.equal(slugifyAscii('  Dev   Tools  '), 'dev-tools');
  assert.equal(slugifyAscii('开发工具'), '');
  assert.equal(slugifyAscii('开发工具 Dev Tools'), 'dev-tools');
});

test('buildSlug: 纯中文名降级成 cat-<短哈希>，且稳定唯一', () => {
  const slug = buildSlug('开发工具', { prefix: 'cat' });
  assert.match(slug, /^cat-[0-9a-f]{8}$/);
  assert.equal(slug, buildSlug('开发工具', { prefix: 'cat' }), '同样的名字必须得到同样的 slug');
  assert.notEqual(slug, buildSlug('产品更新', { prefix: 'cat' }), '不同名字不能撞车');
  assert.notEqual(slug, buildSlug('公司新闻', { prefix: 'cat' }));
});

test('buildSlug: 标签用 tag- 前缀，ASCII 名保留可读形态', () => {
  assert.match(buildSlug('开发工具', { prefix: 'tag' }), /^tag-[0-9a-f]{8}$/);
  assert.equal(buildSlug('Dev Tools', { prefix: 'cat' }), 'dev-tools');
  assert.equal(buildSlug('Dev Tools', { prefix: 'tag' }), 'dev-tools');
});

test('buildSlug: 超过长度上限时截断且不留尾部连字符', () => {
  const slug = buildSlug('a'.repeat(200), { prefix: 'cat', maxLength: 20 });
  assert.equal(slug.length, 20);
  assert.ok(!slug.endsWith('-'));
});

test('resolveUniqueSlug: 逐个后缀找空位', async () => {
  const taken = new Set(['dev-tools', 'dev-tools-2']);
  const slug = await resolveUniqueSlug('dev-tools', async (candidate) => taken.has(candidate), { maxLength: 100 });
  assert.equal(slug, 'dev-tools-3');
});

test('resolveUniqueSlug: 全部候选都被占用时抛错', async () => {
  await assert.rejects(
    () => resolveUniqueSlug('dev-tools', async () => true, { maxAttempts: 3 }),
    (err) => err instanceof TaxonomyError && err.code === 'SLUG_UNRESOLVED'
  );
});

test('isValidSlug: 只接受小写字母 / 数字 / 连字符', () => {
  assert.equal(isValidSlug('dev-tools'), true);
  assert.equal(isValidSlug('dev2'), true);
  assert.equal(isValidSlug('Dev-Tools'), false);
  assert.equal(isValidSlug('-dev'), false);
  assert.equal(isValidSlug('dev-'), false);
  assert.equal(isValidSlug('dev tools'), false);
  assert.equal(isValidSlug(''), false);
  assert.equal(isValidSlug(null), false);
});

test('normalizeCategoryType: 缺省 both，大小写不敏感，非法值抛错', () => {
  assert.equal(normalizeCategoryType(undefined), DEFAULT_CATEGORY_TYPE);
  assert.equal(normalizeCategoryType(null), DEFAULT_CATEGORY_TYPE);
  assert.equal(normalizeCategoryType(''), DEFAULT_CATEGORY_TYPE);
  assert.equal(normalizeCategoryType('products'), 'products');
  assert.equal(normalizeCategoryType(' NEWS '), 'news');
  assert.deepEqual(CATEGORY_TYPES.slice(), ['products', 'news', 'both']);
  assert.throws(
    () => normalizeCategoryType('videos'),
    (err) => err instanceof TaxonomyError && err.code === 'INVALID_CATEGORY_TYPE'
  );
});

test('normalizeCategoryName / normalizeTagName: 空值与超长被拒', () => {
  assert.equal(normalizeCategoryName('  开发工具 '), '开发工具');
  assert.equal(normalizeTagName('  Vue '), 'Vue');
  assert.throws(
    () => normalizeCategoryName('   '),
    (err) => err instanceof TaxonomyError && err.code === 'INVALID_CATEGORY_NAME'
  );
  assert.throws(
    () => normalizeCategoryName('x'.repeat(CATEGORY_NAME_MAX_LENGTH + 1)),
    (err) => err instanceof TaxonomyError && err.code === 'INVALID_CATEGORY_NAME'
  );
  assert.throws(
    () => normalizeTagName(''),
    (err) => err instanceof TaxonomyError && err.code === 'INVALID_TAG_NAME'
  );
  assert.throws(
    () => normalizeTagName('x'.repeat(TAG_NAME_MAX_LENGTH + 1)),
    (err) => err instanceof TaxonomyError && err.code === 'INVALID_TAG_NAME'
  );
});

test('normalizeSortOrder: 缺省 0，非法值抛错', () => {
  assert.equal(normalizeSortOrder(undefined), 0);
  assert.equal(normalizeSortOrder(null), 0);
  assert.equal(normalizeSortOrder('7'), 7);
  assert.equal(normalizeSortOrder(-3), -3);
  assert.throws(
    () => normalizeSortOrder('abc'),
    (err) => err instanceof TaxonomyError && err.code === 'INVALID_SORT_ORDER'
  );
  assert.throws(
    () => normalizeSortOrder(1.5),
    (err) => err instanceof TaxonomyError && err.code === 'INVALID_SORT_ORDER'
  );
});

test('parseTagsJson: 坏数据降级成空数组（不能让列表 500）', () => {
  assert.deepEqual(parseTagsJson(null), []);
  assert.deepEqual(parseTagsJson(undefined), []);
  assert.deepEqual(parseTagsJson(''), []);
  assert.deepEqual(parseTagsJson('not-json'), []);
  assert.deepEqual(parseTagsJson('{"a":1}'), [], '不是数组就当空');
  assert.deepEqual(parseTagsJson('["a","b"]'), ['a', 'b']);
  assert.deepEqual(parseTagsJson(['a', 'b']), ['a', 'b']);
  assert.deepEqual(parseTagsJson(['a', ' a ', '', null, 'b', 'a']), ['a', 'b'], '去空串、去重');
});

test('serializeTags: 归一化后写回 JSON 字符串', () => {
  assert.equal(serializeTags(['a', 'a', 'b']), '["a","b"]');
  assert.equal(serializeTags([]), '[]');
  assert.equal(serializeTags(undefined), '[]');
  assert.equal(serializeTags('["x"]'), '["x"]');
});

test('normalizeTagSlugs: 非数组 / 非法 slug 被拒，合法值去重', () => {
  assert.deepEqual(normalizeTagSlugs(['a', 'a', 'b']), ['a', 'b']);
  assert.throws(
    () => normalizeTagSlugs('a'),
    (err) => err instanceof TaxonomyError && err.code === 'INVALID_TAGS'
  );
  assert.throws(
    () => normalizeTagSlugs(['Not Valid']),
    (err) => err instanceof TaxonomyError && err.code === 'INVALID_SLUG'
  );
  assert.throws(
    () => normalizeTagSlugs(['x'.repeat(61)]),
    (err) => err instanceof TaxonomyError && err.code === 'INVALID_SLUG'
  );
});
