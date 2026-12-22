'use strict';

/**
 * lib/settings-policy.js 的单元测试。
 * 覆盖写路径（严格）与读路径（宽松）两条判定，以及工单优先级收敛。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  SettingsPolicyError,
  assertSafeImageUrl,
  assertSafeLogoUrl,
  assertSafeBanners,
  normalizeSupportPriority,
  isStrictlySafeImageUrl,
  isLooselySafeImageUrl,
  sanitizeSettingsForRead,
  MAX_BANNERS
} = require('../lib/settings-policy');

test('isStrictlySafeImageUrl: 放行站内路径与 http(s) 绝对地址', () => {
  assert.equal(isStrictlySafeImageUrl('/uploads/logo.png'), true);
  assert.equal(isStrictlySafeImageUrl('https://cdn.example.com/a.png?v=2'), true);
  assert.equal(isStrictlySafeImageUrl('http://example.com/a.png'), true);
});

test('isStrictlySafeImageUrl: 拒绝危险形态', () => {
  assert.equal(isStrictlySafeImageUrl(''), false);
  assert.equal(isStrictlySafeImageUrl('//evil.tld/a.png'), false, '协议相对地址');
  assert.equal(isStrictlySafeImageUrl('javascript:alert(1)'), false);
  assert.equal(isStrictlySafeImageUrl('data:image/png;base64,AAAA'), false, '严格路径不放行 data:');
  assert.equal(isStrictlySafeImageUrl('/uploads/../etc/passwd'), false, '路径穿越');
  assert.equal(isStrictlySafeImageUrl('/uploads/a b.png'), false, '空白字符');
  assert.equal(isStrictlySafeImageUrl('ftp://example.com/a.png'), false, '非 http(s) 协议');
});

test('assertSafeImageUrl: 空值按 allowEmpty 处理', () => {
  assert.equal(assertSafeImageUrl(''), '');
  assert.equal(assertSafeImageUrl(undefined), '');
  assert.throws(
    () => assertSafeImageUrl('', { allowEmpty: false, field: '产品配图地址' }),
    (err) => err instanceof SettingsPolicyError && /不能为空/.test(err.message)
  );
});

test('assertSafeImageUrl: 注入形态被拒绝且带稳定错误码', () => {
  assert.throws(
    () => assertSafeImageUrl('x" onerror="alert(1)'),
    (err) => err instanceof SettingsPolicyError && err.code === 'INVALID_IMAGE_URL'
  );
});

test('assertSafeLogoUrl: 使用 INVALID_LOGO_URL 错误码', () => {
  assert.equal(assertSafeLogoUrl('/uploads/logo.png'), '/uploads/logo.png');
  assert.throws(
    () => assertSafeLogoUrl('javascript:alert(1)'),
    (err) => err.code === 'INVALID_LOGO_URL'
  );
});

test('assertSafeBanners: 非数组 / 超量 / 非对象条目均拒绝', () => {
  assert.throws(() => assertSafeBanners('nope'), (err) => err.code === 'INVALID_BANNERS');
  assert.throws(() => assertSafeBanners(new Array(MAX_BANNERS + 1).fill({})), (err) => err.code === 'INVALID_BANNERS');
  assert.throws(() => assertSafeBanners(['x']), (err) => err.code === 'INVALID_BANNERS');
});

test('assertSafeBanners: 归一化标题/描述，图片过白名单', () => {
  const out = assertSafeBanners([
    { image: '/uploads/b.png', title: '  标题  ', description: ' 描述 ', extra: 1 }
  ]);
  assert.equal(out.length, 1);
  assert.equal(out[0].title, '标题');
  assert.equal(out[0].description, '描述');
  assert.equal(out[0].image, '/uploads/b.png');
  assert.equal(out[0].extra, 1, '未知字段原样保留');
  assert.throws(
    () => assertSafeBanners([{ image: 'javascript:alert(1)' }]),
    (err) => err.code === 'INVALID_BANNER_IMAGE'
  );
});

test('normalizeSupportPriority: 白名单收敛，未知值回落 normal', () => {
  assert.equal(normalizeSupportPriority('HIGH'), 'high');
  assert.equal(normalizeSupportPriority(' low '), 'low');
  assert.equal(normalizeSupportPriority('"><script>'), 'normal');
  assert.equal(normalizeSupportPriority(undefined), 'normal');
});

test('sanitizeSettingsForRead: 拦下危险存量值并产出 warnings', () => {
  const result = sanitizeSettingsForRead({
    logo: 'javascript:alert(1)',
    banners: [
      { image: '/uploads/ok.png', title: 'ok' },
      { image: 'x" onerror="alert(1)', title: 'bad' },
      'not-an-object'
    ]
  });
  assert.equal(result.logo, '');
  assert.equal(result.banners.length, 2, '非对象条目被过滤');
  assert.equal(result.banners[0].image, '/uploads/ok.png');
  assert.equal(result.banners[1].image, '');
  assert.equal(result.warnings.length, 2);
});

test('sanitizeSettingsForRead: 宽松判定保留相对路径与 data:image', () => {
  assert.equal(isLooselySafeImageUrl('img/我的 logo.png'), true);
  assert.equal(isLooselySafeImageUrl('data:image/png;base64,AAAA'), true);
  assert.equal(isLooselySafeImageUrl('data:text/html,<script>'), false);
  assert.equal(isLooselySafeImageUrl('javascript:alert(1)'), false);
  const result = sanitizeSettingsForRead({ logo: 'img/logo.png' });
  assert.equal(result.logo, 'img/logo.png');
  assert.deepEqual(result.warnings, []);
});
