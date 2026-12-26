'use strict';

/**
 * 分类 / 标签的「受控词表」规则 —— 唯一事实来源。
 *
 * 为什么单独抽一个模块：
 *   - 分类（categories）与标签（tags）是**受控词表**：取值来自一张表，
 *     不是随手输入的自由文本。词表的规则（类型、slug 形态、长度上限）
 *     必须只有一份，否则 REST 与后台工具各写一份就会漂移。
 *   - slug 的生成规则尤其不能各写一份：中文名 → ASCII slug 的降级策略
 *     （拼音做不到时用 `cat-<短哈希>`）一旦两处不一致，桌面端写进去的
 *     slug 和前台读出来的就对不上，词表就废了。
 *
 * 设计约束（与数据库结构一一对应）：
 *   - categories.name 与 products.category / news.category 的取值对应
 *     （**按名字引用**，不是外键 —— 前台仍按旧方式读 category 字段）。
 *   - categories.slug / tags.slug 是稳定标识，全局唯一。
 *   - products.tags / news.tags 存 JSON 数组，元素是 **tag 的 slug**。
 *
 * 错误码（稳定字符串，便于日志聚合与前端文案映射）：
 *   INVALID_CATEGORY_TYPE / INVALID_CATEGORY_NAME / INVALID_TAG_NAME /
 *   INVALID_SORT_ORDER / INVALID_SLUG / INVALID_TAGS / SLUG_UNRESOLVED
 */

const crypto = require('crypto');

/** 分类的适用内容类型：products（仅产品）/ news（仅动态）/ both（两者通用）。 */
const CATEGORY_TYPES = Object.freeze(['products', 'news', 'both']);

/** 分类类型的缺省值。 */
const DEFAULT_CATEGORY_TYPE = 'both';

/** 长度上限 —— 与 categories / tags 表的列宽严格对齐。 */
const CATEGORY_NAME_MAX_LENGTH = 100;
const CATEGORY_SLUG_MAX_LENGTH = 100;
const TAG_NAME_MAX_LENGTH = 60;
const TAG_SLUG_MAX_LENGTH = 60;

/** slug 白名单：小写字母 / 数字，段与段之间用单个连字符。 */
const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** 自动生成 slug 时用于区分「分类」与「标签」的前缀。 */
const CATEGORY_SLUG_PREFIX = 'cat';
const TAG_SLUG_PREFIX = 'tag';

/** 自动生成 slug 时的哈希长度（sha1 十六进制前 N 位）。 */
const SLUG_HASH_LENGTH = 8;

class TaxonomyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'TaxonomyError';
    this.code = code;
  }
}

/**
 * 归一化文本：非字符串一律当作空串（不隐式转换数字等类型）。
 *
 * @param {unknown} value
 * @returns {string}
 */
function normalizeText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * 去掉数组里的空串 / 非字符串元素，并按首次出现顺序去重。
 *
 * @param {unknown[]} list
 * @returns {string[]}
 */
function dedupeStrings(list) {
  const result = [];
  const seen = new Set();
  if (!Array.isArray(list)) return result;
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const text = item.trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    result.push(text);
  }
  return result;
}

/**
 * 短哈希 —— 中文名无法转成可读 ASCII 时的兜底标识。
 *
 * 用 sha1 而不是 crc32：短哈希会直接出现在 slug 里（可见、可复制），
 * 碰撞概率必须足够低。8 位十六进制 = 32 bit，对词表规模完全够用。
 *
 * @param {string} value
 * @param {number} [length]
 * @returns {string}
 */
function shortHash(value, length = SLUG_HASH_LENGTH) {
  return crypto.createHash('sha1').update(String(value), 'utf8').digest('hex').slice(0, length);
}

/**
 * 把名字里的 ASCII 部分转成 slug 形态：小写、非字母数字压成连字符。
 *
 * 注意：中文等非 ASCII 字符会被当作分隔符 —— 这样
 * 「开发工具 Dev Tools」能得到可读的 `dev-tools`，而纯中文名会得到空串，
 * 由调用方降级到 `cat-<短哈希>`。
 *
 * @param {string} value
 * @returns {string}
 */
function slugifyAscii(value) {
  return String(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * 由名字生成 slug **基名**（不含唯一性处理）。
 *
 * 规则：
 *   - 名字里有 ASCII 词 → 用它（`Dev Tools` → `dev-tools`）
 *   - 纯中文等无法转写的名字 → `<prefix>-<短哈希>`（`开发工具` → `cat-1a2b3c4d`）
 *
 * 取拼音需要额外的词典依赖，收益（可读性）远小于成本（依赖 + 词表维护），
 * 所以这里走「哈希兜底」路线 —— slug 的职责是**稳定标识**，不是给人读的。
 *
 * @param {string} name
 * @param {{prefix?: string, maxLength?: number}} [options]
 * @returns {string}
 */
function buildSlug(name, options = {}) {
  const prefix = options.prefix || CATEGORY_SLUG_PREFIX;
  const maxLength = options.maxLength || CATEGORY_SLUG_MAX_LENGTH;
  const text = normalizeText(name);

  let base = slugifyAscii(text);
  if (!base) base = prefix + '-' + shortHash(text);
  if (base.length > maxLength) {
    base = base.slice(0, maxLength).replace(/-+$/, '');
  }
  return base;
}

/**
 * slug 是否合法（小写字母 / 数字 / 连字符，且不以连字符开头结尾）。
 *
 * @param {unknown} value
 * @returns {boolean}
 */
function isValidSlug(value) {
  return typeof value === 'string' && value.length > 0 && SLUG_PATTERN.test(value);
}

/**
 * 把基名解析成一个**库里不存在**的 slug。
 *
 * 依次尝试：`base`、`base-2`、`base-3`……
 * 显式传入的 slug 不走这里（冲突要报 409，让调用方自己改）；
 * 自动生成的 slug 走这里（必须保证唯一，不能因为撞车就失败）。
 *
 * @param {string} base
 * @param {(candidate: string) => Promise<boolean>} existsFn 判断候选是否已被占用
 * @param {{maxLength?: number, maxAttempts?: number}} [options]
 * @returns {Promise<string>}
 * @throws {TaxonomyError} SLUG_UNRESOLVED —— 试够了仍找不到空位
 */
async function resolveUniqueSlug(base, existsFn, options = {}) {
  const maxLength = options.maxLength || CATEGORY_SLUG_MAX_LENGTH;
  const maxAttempts = options.maxAttempts || 500;

  let candidate = base;
  for (let attempt = 0; attempt <= maxAttempts; attempt += 1) {
    const taken = await existsFn(candidate);
    if (!taken) return candidate;

    const suffix = '-' + String(attempt + 2);
    const head = base.slice(0, Math.max(1, maxLength - suffix.length)).replace(/-+$/, '');
    candidate = head + suffix;
  }
  throw new TaxonomyError('SLUG_UNRESOLVED', '无法生成唯一的 slug，请手动指定');
}

/**
 * 校验分类类型。
 *
 * @param {unknown} value
 * @returns {'products'|'news'|'both'}
 * @throws {TaxonomyError} INVALID_CATEGORY_TYPE
 */
function normalizeCategoryType(value) {
  if (value === undefined || value === null) return DEFAULT_CATEGORY_TYPE;
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!text) return DEFAULT_CATEGORY_TYPE;
  if (CATEGORY_TYPES.indexOf(text) === -1) {
    throw new TaxonomyError('INVALID_CATEGORY_TYPE', '分类类型只能是 products / news / both');
  }
  return text;
}

/**
 * 校验分类名称。
 *
 * @param {unknown} value
 * @param {number} [maxLength]
 * @returns {string}
 * @throws {TaxonomyError} INVALID_CATEGORY_NAME
 */
function normalizeCategoryName(value, maxLength = CATEGORY_NAME_MAX_LENGTH) {
  const text = normalizeText(value);
  if (!text) {
    throw new TaxonomyError('INVALID_CATEGORY_NAME', '分类名称不能为空');
  }
  if (text.length > maxLength) {
    throw new TaxonomyError('INVALID_CATEGORY_NAME', `分类名称长度不能超过 ${maxLength} 个字符`);
  }
  return text;
}

/**
 * 校验标签名称。
 *
 * @param {unknown} value
 * @param {number} [maxLength]
 * @returns {string}
 * @throws {TaxonomyError} INVALID_TAG_NAME
 */
function normalizeTagName(value, maxLength = TAG_NAME_MAX_LENGTH) {
  const text = normalizeText(value);
  if (!text) {
    throw new TaxonomyError('INVALID_TAG_NAME', '标签名称不能为空');
  }
  if (text.length > maxLength) {
    throw new TaxonomyError('INVALID_TAG_NAME', `标签名称长度不能超过 ${maxLength} 个字符`);
  }
  return text;
}

/**
 * 校验排序值。
 *
 * @param {unknown} value
 * @returns {number}
 * @throws {TaxonomyError} INVALID_SORT_ORDER
 */
function normalizeSortOrder(value) {
  if (value === undefined || value === null || value === '') return 0;
  const parsed = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) {
    throw new TaxonomyError('INVALID_SORT_ORDER', '排序值必须是整数');
  }
  return parsed;
}

/**
 * 解析 tags 列（JSON 数组）→ 字符串数组。
 *
 * 容错要求（硬性）：解析失败必须降级成空数组，**不能让整个列表 500**。
 * 一条坏数据不应该把整张列表页打挂 —— 内容管理工具还要能把它改回来。
 *
 * 驱动返回 JSON 列时可能是数组（MySQL 原生 JSON 列）也可能是字符串
 * （MariaDB 把 JSON 当 LONGTEXT 送回来），两种都要认。
 *
 * @param {unknown} raw
 * @returns {string[]}
 */
function parseTagsJson(raw) {
  if (raw === undefined || raw === null) return [];
  if (Array.isArray(raw)) return dedupeStrings(raw);
  if (typeof raw !== 'string') return [];

  const text = raw.trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? dedupeStrings(parsed) : [];
  } catch (err) {
    console.error('[taxonomy] tags 列不是合法 JSON，已按空数组处理:', err.message);
    return [];
  }
}

/**
 * 序列化 tags 数组 → 写入 JSON 列的字符串。
 *
 * @param {unknown} tags
 * @returns {string}
 */
function serializeTags(tags) {
  return JSON.stringify(parseTagsJson(tags));
}

/**
 * 校验并归一化调用方传入的标签 slug 数组。
 *
 * @param {unknown} value
 * @param {number} [maxLength]
 * @returns {string[]}
 * @throws {TaxonomyError} INVALID_TAGS / INVALID_SLUG
 */
function normalizeTagSlugs(value, maxLength = TAG_SLUG_MAX_LENGTH) {
  if (!Array.isArray(value)) {
    throw new TaxonomyError('INVALID_TAGS', 'tags 必须是字符串数组');
  }
  const list = dedupeStrings(value);
  for (const slug of list) {
    if (slug.length > maxLength) {
      throw new TaxonomyError('INVALID_SLUG', `标签 slug 长度不能超过 ${maxLength} 个字符`);
    }
    if (!isValidSlug(slug)) {
      throw new TaxonomyError('INVALID_SLUG', `标签 slug 不合法：${slug}`);
    }
  }
  return list;
}

module.exports = {
  TaxonomyError,
  // 常量
  CATEGORY_TYPES,
  DEFAULT_CATEGORY_TYPE,
  CATEGORY_NAME_MAX_LENGTH,
  CATEGORY_SLUG_MAX_LENGTH,
  TAG_NAME_MAX_LENGTH,
  TAG_SLUG_MAX_LENGTH,
  SLUG_PATTERN,
  CATEGORY_SLUG_PREFIX,
  TAG_SLUG_PREFIX,
  // slug 生成
  slugifyAscii,
  shortHash,
  buildSlug,
  isValidSlug,
  resolveUniqueSlug,
  // 字段归一化
  normalizeText,
  dedupeStrings,
  normalizeCategoryType,
  normalizeCategoryName,
  normalizeTagName,
  normalizeSortOrder,
  // tags 列
  parseTagsJson,
  serializeTags,
  normalizeTagSlugs
};
