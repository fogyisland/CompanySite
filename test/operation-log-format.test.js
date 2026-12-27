'use strict';

/**
 * public/js/operation-log-format.js 的单元测试。
 *
 * 覆盖：
 *   - 操作码 → 中文名称 / 徽标色调 / 未登记操作码回退
 *   - 操作对象列：裸 ID 加上类型前缀
 *   - 历史英文详情的解析（产品 / 设置 / 批量 / 订单 / 分类标签 / 横条）
 *   - 早期乱码产品名的降级显示（不直接漏出 U+FFFD）
 *   - 新版本中文详情原样透传
 *   - 操作类型过滤的通配/精确匹配语义与下拉分组
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const formatter = require('../public/js/operation-log-format.js');

test('操作码翻译为中文名称与徽标色调', () => {
  assert.equal(formatter.label('PRODUCT_UPDATE'), '修改产品');
  assert.equal(formatter.label('PRODUCT_DELETE'), '删除产品');
  assert.equal(formatter.label('PRODUCT_BATCH_DELETE'), '批量删除产品');
  assert.equal(formatter.label('SETTINGS_UPDATE'), '修改网站设置');
  assert.equal(formatter.label('ORDER_GENERATE_CODES'), '生成激活码');
  assert.equal(formatter.tone('PRODUCT_CREATE'), 'success');
  assert.equal(formatter.tone('PRODUCT_UPDATE'), 'info');
  assert.equal(formatter.tone('PRODUCT_BATCH_EDIT'), 'warning');
  assert.equal(formatter.tone('PRODUCT_DELETE'), 'danger');
  assert.equal(formatter.tone('PRODUCT_BATCH_DELETE'), 'danger');
});

test('未登记操作码保留原名，空值显示未知操作', () => {
  assert.equal(formatter.label('SOME_FUTURE_ACTION'), 'SOME_FUTURE_ACTION');
  assert.equal(formatter.label(''), '未知操作');
  assert.equal(formatter.label(null), '未知操作');
  assert.equal(formatter.tone('SOME_FUTURE_ACTION'), 'neutral');
});

test('操作对象列把裸 ID 加上类型前缀', () => {
  assert.equal(formatter.formatTarget('PRODUCT_UPDATE', '4'), '产品 #4');
  assert.equal(formatter.formatTarget('PRODUCT_UPDATE', 4), '产品 #4');
  assert.equal(formatter.formatTarget('PRODUCT_DELETE', '6'), '产品 #6');
  assert.equal(formatter.formatTarget('PRODUCT_BATCH_DELETE', null), '批量操作');
  assert.equal(formatter.formatTarget('SETTINGS_UPDATE', 'website'), '网站设置');
  assert.equal(formatter.formatTarget('SETTINGS_UPDATE', null), '网站设置');
  assert.equal(formatter.formatTarget('ORDER_GENERATE_CODE', '12'), '订单 #12');
  assert.equal(formatter.formatTarget('CATEGORY_UPDATE', '3'), '分类 #3');
  assert.equal(formatter.formatTarget('TAG_DELETE', '8'), '标签 #8');
  assert.equal(formatter.formatTarget('BANNERS_UPDATE', null), '首页横条');
  assert.equal(formatter.formatTarget('UNKNOWN_ACTION', null), '—');
  assert.equal(formatter.formatTarget('UNKNOWN_ACTION', 'raw'), 'raw');
});

test('产品历史英文详情解析为中文', () => {
  assert.equal(
    formatter.formatDetails('PRODUCT_UPDATE', 'Updated product: 小铭邮件管理百宝箱专业版, Price: 0'),
    '修改产品「小铭邮件管理百宝箱专业版」，价格 ¥0'
  );
  assert.equal(
    formatter.formatDetails('PRODUCT_CREATE', 'Created product: smoke-shared-code, Price: undefined'),
    '新建产品「smoke-shared-code」'
  );
  assert.equal(
    formatter.formatDetails('PRODUCT_CREATE', 'Created product: Demo, Price: 99.5'),
    '新建产品「Demo」，价格 ¥99.5'
  );
  assert.equal(
    formatter.formatDetails('PRODUCT_DELETE', 'Deleted product: EXPIRE_API_TEST'),
    '删除产品「EXPIRE_API_TEST」'
  );
});

test('早期乱码产品名降级显示，不把 U+FFFD 直接渲染出来', () => {
  const garbled = '\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD-001';
  const text = formatter.formatDetails('PRODUCT_DELETE', 'Deleted product: ' + garbled);
  assert.equal(text, '删除产品「-001」（早期记录乱码）');
  assert.equal(text.includes('\uFFFD'), false);

  const allBroken = formatter.formatDetails('PRODUCT_DELETE', 'Deleted product: \uFFFD\uFFFD\uFFFD');
  assert.equal(allBroken, '删除产品「名称已损坏」（早期记录乱码）');
});

test('网站设置变更解析为中文字段名', () => {
  assert.equal(
    formatter.formatDetails('SETTINGS_UPDATE', 'Updated settings: companyName, description, adminEmail, siteTheme'),
    '修改网站设置：公司名称、网站描述、管理员邮箱、站点主题'
  );
  assert.equal(
    formatter.formatDetails('SETTINGS_UPDATE', 'Updated settings: companyName, httpPort, httpsPort, unknownField'),
    '修改网站设置：公司名称、HTTP 端口、HTTPS 端口、unknownField'
  );
  assert.equal(formatter.formatDetails('SETTINGS_UPDATE', 'Updated settings:'), '修改网站设置');
});

test('批量操作详情解析为中文', () => {
  assert.equal(
    formatter.formatDetails('PRODUCT_BATCH_DELETE', 'Batch deleted 0 products, blocked 1'),
    '批量删除产品：已删除 0 个，跳过 1 个'
  );
  assert.equal(
    formatter.formatDetails('PRODUCT_BATCH_STATUS', 'Batch status disabled 2 products'),
    '批量下架 2 个产品'
  );
  assert.equal(
    formatter.formatDetails('PRODUCT_BATCH_STATUS', 'Batch status enabled 3 products'),
    '批量上架 3 个产品'
  );
  assert.equal(
    formatter.formatDetails('PRODUCT_BATCH_IMPORT', 'Imported 2 products, skipped 1'),
    '批量导入产品：导入 2 个，跳过 1 个'
  );
  assert.equal(
    formatter.formatDetails('PRODUCT_BATCH_EDIT', 'Batch edited 2 products: {"category":"企业软件","featured":true}'),
    '批量修改 2 个产品：分类=企业软件，推荐=是'
  );
  assert.equal(
    formatter.formatDetails('PRODUCT_BATCH_EDIT', 'Batch edited 0 products: {"category":"\\uFFFD\\uFFFD"}'),
    '批量修改 0 个产品：分类=（名称乱码）'
  );
  assert.equal(
    formatter.formatDetails('PRODUCT_BATCH_EDIT', 'Batch edited 1 products: {not-json'),
    '批量修改 1 个产品：{not-json'
  );
});

test('订单、分类标签与横条详情解析为中文', () => {
  assert.equal(
    formatter.formatDetails('ORDER_GENERATE_CODE', 'Generated verification code for order #12'),
    '为订单 #12 生成订单验证码'
  );
  assert.equal(
    formatter.formatDetails('ORDER_GENERATE_CODES', 'Generated activation codes for order #12'),
    '为订单 #12 生成激活码'
  );
  assert.equal(
    formatter.formatDetails('CATEGORY_CREATE', 'Category #3 (企业软件 / enterprise-software)'),
    '分类「企业软件」（别名 enterprise-software，ID #3）'
  );
  assert.equal(
    formatter.formatDetails('TAG_DELETE', 'Tag #8 (效率工具)'),
    '标签「效率工具」（ID #8）'
  );
  assert.equal(
    formatter.formatDetails('BANNERS_UPDATE', 'Banners: 4 条'),
    '共 4 条横条'
  );
});

test('中文详情原样透传，空详情返回空串', () => {
  assert.equal(
    formatter.formatDetails('PRODUCT_CREATE', '新建产品「小铭邮件管理百宝箱专业版」，价格 ¥0'),
    '新建产品「小铭邮件管理百宝箱专业版」，价格 ¥0'
  );
  assert.equal(formatter.formatDetails('PRODUCT_UPDATE', ''), '');
  assert.equal(formatter.formatDetails('PRODUCT_UPDATE', null), '');
});

test('操作类型过滤：精确匹配与前缀通配语义', () => {
  assert.equal(formatter.matchesAction('', 'PRODUCT_UPDATE'), true);
  assert.equal(formatter.matchesAction('PRODUCT_UPDATE', 'PRODUCT_UPDATE'), true);
  assert.equal(formatter.matchesAction('PRODUCT_UPDATE', 'PRODUCT_BATCH_UPDATE'), false);
  assert.equal(formatter.matchesAction('PRODUCT_*', 'PRODUCT_DELETE'), true);
  assert.equal(formatter.matchesAction('PRODUCT_BATCH_*', 'PRODUCT_BATCH_EDIT'), true);
  assert.equal(formatter.matchesAction('PRODUCT_BATCH_*', 'PRODUCT_UPDATE'), false);
  assert.equal(formatter.matchesAction('ORDER_GENERATE_CODE', 'ORDER_GENERATE_CODES'), false);
  assert.equal(formatter.matchesAction('ACTIVATE*', 'ACTIVATE_FAILED'), true);
});

test('操作类型下拉分组：每个选项都有值和非空中文标签', () => {
  const groups = formatter.filterGroups();
  assert.ok(groups.length >= 4);
  for (const group of groups) {
    assert.ok(group.label, '分组必须有名称');
    assert.ok(group.options.length > 0, group.label + ' 必须有选项');
    for (const option of group.options) {
      assert.match(option.value, /^[A-Z0-9_]+\*?$/);
      assert.ok(option.label && option.label.trim().length > 0, option.value + ' 必须有标签');
    }
  }
  const productGroup = groups.find((group) => group.label === '产品管理');
  const option = productGroup.options.find((item) => item.value === 'PRODUCT_UPDATE');
  assert.equal(option.label, '修改产品');
});