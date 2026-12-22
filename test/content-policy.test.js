'use strict';

/**
 * lib/content-policy.js 的单元测试。
 *
 * 覆盖 REST（strict=false）与 MCP（strict=true）两种口径，
 * 尤其锁住 strict 模式下 cover_image 的「先判协议、再判字符」分层顺序。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  ContentPolicyError,
  validateNewsIdentity,
  validateTitle,
  validateSlug,
  validateCoverImage,
  validateContentHtml,
  validateExcerpt,
  validateCategory,
  validateNewsPayload,
  validateNewsPatch
} = require('../lib/content-policy');

function expectCode(fn, code) {
  assert.throws(fn, (err) => err instanceof ContentPolicyError && err.code === code);
}

test('validateNewsIdentity: 必填、slug 格式与长度', () => {
  assert.deepEqual(validateNewsIdentity({ title: '标题', slug: 'abc-1' }), { title: '标题', slug: 'abc-1' });
  expectCode(() => validateNewsIdentity({ title: 'x' }), 'TITLE_SLUG_REQUIRED');
  expectCode(() => validateNewsIdentity({ title: 'x', slug: 'ABC' }), 'SLUG_FORMAT');
  expectCode(() => validateNewsIdentity({ title: 'x', slug: 'a'.repeat(256) }), 'SLUG_TOO_LONG');
});

test('validateTitle / validateSlug: 空值与超长', () => {
  assert.equal(validateTitle('  hi  '), 'hi');
  expectCode(() => validateTitle('   '), 'TITLE_REQUIRED');
  expectCode(() => validateTitle('x'.repeat(256)), 'TITLE_TOO_LONG');
  expectCode(() => validateSlug(''), 'SLUG_REQUIRED');
  expectCode(() => validateSlug('a b'), 'SLUG_FORMAT');
});

test('validateCoverImage: non-strict 只检查长度，原样放行', () => {
  assert.equal(validateCoverImage('anything at all'), 'anything at all');
  assert.equal(validateCoverImage(''), '');
  expectCode(() => validateCoverImage('/' + 'a'.repeat(500)), 'COVER_IMAGE_TOO_LONG');
});

test('validateCoverImage: strict 白名单与分层报错顺序', () => {
  assert.equal(validateCoverImage('', { strict: true }), '');
  assert.equal(validateCoverImage('/uploads/doc-images/a.png', { strict: true }), '/uploads/doc-images/a.png');
  assert.equal(validateCoverImage('https://cdn.example.com/a.png?v=2', { strict: true }), 'https://cdn.example.com/a.png?v=2');

  expectCode(() => validateCoverImage('//evil.tld/a.png', { strict: true }), 'COVER_IMAGE_PROTOCOL_RELATIVE');
  expectCode(() => validateCoverImage('/a/../b.png', { strict: true }), 'COVER_IMAGE_TRAVERSAL');
  expectCode(() => validateCoverImage('/a b.png', { strict: true }), 'COVER_IMAGE_CHARS');
  expectCode(() => validateCoverImage('http://example.com/a.png', { strict: true }), 'COVER_IMAGE_SCHEME');
  expectCode(() => validateCoverImage('javascript:alert(1)', { strict: true }), 'COVER_IMAGE_SCHEME');
  expectCode(() => validateCoverImage('https://nodot/a.png', { strict: true }), 'COVER_IMAGE_HOST');
  expectCode(() => validateCoverImage('relative.png', { strict: true }), 'COVER_IMAGE_SCHEME');
});

test('validateContentHtml: non-strict 原样返回，strict 走闸门', () => {
  const raw = '<script>alert(1)</script>';
  assert.equal(validateContentHtml(raw), raw, 'REST 口径不做净化（由渲染端 DOMPurify 兜底）');
  assert.equal(validateContentHtml('<p>ok</p>', { strict: true }), '<p>ok</p>');

  expectCode(() => validateContentHtml('   ', { strict: true }), 'CONTENT_EMPTY');
  expectCode(() => validateContentHtml(undefined, { strict: true }), 'CONTENT_REQUIRED');
  expectCode(() => validateContentHtml(123, { strict: true }), 'CONTENT_TYPE');
  expectCode(() => validateContentHtml('<script>x</script>', { strict: true }), 'CONTENT_UNSAFE');
  expectCode(() => validateContentHtml('<img src=x onerror=alert(1)>', { strict: true }), 'CONTENT_UNSAFE');
  expectCode(() => validateContentHtml('<a href="javascript:alert(1)">x</a>', { strict: true }), 'CONTENT_UNSAFE');
  expectCode(() => validateContentHtml('x'.repeat(100001), { strict: true }), 'CONTENT_TOO_LONG');
});

test('validateExcerpt / validateCategory: 宽松与严格两套上限', () => {
  assert.equal(validateExcerpt('  摘要  '), '摘要');
  expectCode(() => validateExcerpt('x'.repeat(2001), { strict: true }), 'EXCERPT_TOO_LONG');
  assert.equal(validateExcerpt('x'.repeat(2001)).length, 2001, 'REST 上限是 65535');
  expectCode(() => validateCategory('x'.repeat(51)), 'CATEGORY_TOO_LONG');
});

test('validateNewsPayload: 组装完整载荷', () => {
  const payload = validateNewsPayload({
    title: ' 标题 ',
    slug: 'hello',
    excerpt: '摘要',
    content_html: '<p>正文</p>',
    cover_image: '/uploads/a.png',
    category: '公告',
    is_pinned: 1,
    sort_order: '7'
  }, { strict: true });
  assert.equal(payload.title, '标题');
  assert.equal(payload.slug, 'hello');
  assert.equal(payload.isPinned, true);
  assert.equal(payload.sortOrder, 7);
  assert.equal(payload.coverImage, '/uploads/a.png');
});

test('validateNewsPatch: 只校验显式提供的字段', () => {
  const patch = validateNewsPatch({ title: '新标题' }, { strict: true });
  assert.deepEqual(Object.keys(patch), ['title']);
  assert.equal(patch.title, '新标题');
  // 历史数据 cover_image 不合规，但本次没碰它 → 不阻塞无关修改
  const onlyTitle = validateNewsPatch({ cover_image: undefined, title: 'x' });
  assert.deepEqual(Object.keys(onlyTitle), ['title']);
});
