'use strict';

/**
 * lib/order-policy.js 的单元测试。
 *
 * 重点回归两个历史坑：
 *   1. 草稿产品必须不可下单（B-2 内联副本漏掉这道闸）；
 *   2. 多方案订单的授权时长必须来自 tier.duration（月），而不是不存在的 durationDays。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  ORDER_ITEM_ERROR_CODES,
  DEFAULT_DURATION_DAYS,
  isProductOrderable,
  validateOrderItemShape,
  resolveOrderItemPricing,
  resolveAndValidateOrderItem
} = require('../lib/order-policy');

const publishedProduct = {
  id: 1,
  name: '测试产品',
  shortName: 'test',
  price: 100,
  status: 'published',
  pricingTiers: [
    { label: '月付', duration: 1, price: 30 },
    { label: '年付', duration: 12, price: 300 }
  ]
};

test('validateOrderItemShape: 形状校验与错误码', () => {
  assert.deepEqual(validateOrderItemShape(null), { error: ORDER_ITEM_ERROR_CODES.INVALID_ITEM });
  assert.deepEqual(validateOrderItemShape({}), { error: ORDER_ITEM_ERROR_CODES.INVALID_PRODUCT_ID });
  assert.deepEqual(validateOrderItemShape({ productId: 1.5 }), { error: ORDER_ITEM_ERROR_CODES.INVALID_PRODUCT_ID });
  assert.deepEqual(
    validateOrderItemShape({ productId: 1, quantity: 0, tierIndex: -1 }),
    { error: ORDER_ITEM_ERROR_CODES.INVALID_QUANTITY }
  );
  assert.deepEqual(
    validateOrderItemShape({ productId: 1, quantity: 100, tierIndex: -1 }),
    { error: ORDER_ITEM_ERROR_CODES.INVALID_QUANTITY }
  );
  assert.deepEqual(
    validateOrderItemShape({ productId: 1, quantity: 1, tierIndex: '0' }),
    { error: ORDER_ITEM_ERROR_CODES.INVALID_TIER_INDEX },
    '字符串 tierIndex 不做宽松转换'
  );
  assert.deepEqual(
    validateOrderItemShape({ productId: 1, quantity: 2, tierIndex: -1 }),
    { productId: 1, quantity: 2, tierIndex: -1 }
  );
});

test('isProductOrderable: 只认 published', () => {
  assert.equal(isProductOrderable({ status: 'published' }), true);
  assert.equal(isProductOrderable({ status: 'draft' }), false);
  assert.equal(isProductOrderable({}), false);
  assert.equal(isProductOrderable(null), false);
});

test('resolveOrderItemPricing: 基础方案用产品价，时长 365 天', () => {
  const result = resolveOrderItemPricing({ productId: 1, quantity: 1, tierIndex: -1 }, publishedProduct);
  assert.equal(result.error, undefined);
  assert.equal(result.normalized.price, 100);
  assert.equal(result.normalized.durationDays, DEFAULT_DURATION_DAYS);
});

test('resolveOrderItemPricing: 多方案价格与「月 → 天」时长换算', () => {
  const monthly = resolveOrderItemPricing({ productId: 1, quantity: 1, tierIndex: 0 }, publishedProduct);
  assert.equal(monthly.normalized.price, 30);
  assert.equal(monthly.normalized.durationDays, Math.round(365 / 12), '1 个月 = 30 天');

  const yearly = resolveOrderItemPricing({ productId: 1, quantity: 1, tierIndex: 1 }, publishedProduct);
  assert.equal(yearly.normalized.price, 300);
  assert.equal(yearly.normalized.durationDays, 365, '12 个月 = 365 天');
});

test('resolveOrderItemPricing: 越界/缺方案/价格非法', () => {
  assert.deepEqual(
    resolveOrderItemPricing({ productId: 1, quantity: 1, tierIndex: 5 }, publishedProduct),
    { error: ORDER_ITEM_ERROR_CODES.TIER_OUT_OF_RANGE }
  );
  assert.deepEqual(
    resolveOrderItemPricing({ productId: 1, quantity: 1, tierIndex: 0 }, { ...publishedProduct, pricingTiers: null }),
    { error: ORDER_ITEM_ERROR_CODES.TIER_NOT_AVAILABLE }
  );
  assert.deepEqual(
    resolveOrderItemPricing({ productId: 1, quantity: 1, tierIndex: -1 }, { ...publishedProduct, price: 'abc' }),
    { error: ORDER_ITEM_ERROR_CODES.PRICE_NOT_AVAILABLE }
  );
});

test('resolveAndValidateOrderItem: 产品不存在 / 草稿不可下单', async () => {
  const notFound = await resolveAndValidateOrderItem(
    { productId: 9, quantity: 1, tierIndex: -1 },
    async () => null
  );
  assert.deepEqual(notFound, { error: ORDER_ITEM_ERROR_CODES.PRODUCT_NOT_FOUND });

  const draft = await resolveAndValidateOrderItem(
    { productId: 1, quantity: 1, tierIndex: -1 },
    async () => ({ ...publishedProduct, status: 'draft' })
  );
  assert.deepEqual(draft, { error: ORDER_ITEM_ERROR_CODES.PRODUCT_NOT_AVAILABLE });
});

test('resolveAndValidateOrderItem: 正常路径返回服务端正本价格（忽略客户端价格）', async () => {
  const result = await resolveAndValidateOrderItem(
    { productId: 1, quantity: 2, tierIndex: 1, price: 0.01, totalAmount: 0.02 },
    async (id) => (id === 1 ? publishedProduct : null)
  );
  assert.equal(result.error, undefined);
  assert.equal(result.normalized.price, 300);
  assert.equal(result.normalized.quantity, 2);
  assert.equal(result.normalized.durationDays, 365);
});

test('resolveAndValidateOrderItem: 缺少 loadProduct 时抛 TypeError', async () => {
  await assert.rejects(
    () => resolveAndValidateOrderItem({ productId: 1, quantity: 1, tierIndex: -1 }),
    TypeError
  );
});
