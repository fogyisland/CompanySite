'use strict';

/**
 * lib/mcp/tokens.js 的单元测试 —— 令牌生成/哈希/作用域判定。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  MCP_TOKEN_PREFIX,
  generateMcpToken,
  hashMcpToken,
  getMcpTokenPreview,
  parseMcpScopes,
  normalizeMcpScopes,
  mcpScopeAllows,
  formatMcpScopes
} = require('../lib/mcp/tokens');

test('generateMcpToken: 前缀 + 64 位 hex，每次不同', () => {
  const a = generateMcpToken();
  const b = generateMcpToken();
  assert.ok(a.startsWith(MCP_TOKEN_PREFIX));
  assert.match(a, /^mcp_[0-9a-f]{64}$/);
  assert.notEqual(a, b);
});

test('hashMcpToken: sha256 十六进制、确定性、不同令牌不同摘要', () => {
  const token = 'mcp_abc';
  const hash = hashMcpToken(token);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(hash, hashMcpToken(token));
  assert.notEqual(hash, hashMcpToken('mcp_abd'));
});

test('getMcpTokenPreview: 只暴露前 12 位', () => {
  assert.equal(getMcpTokenPreview('short'), 'short');
  assert.equal(getMcpTokenPreview('mcp_0123456789abcdef'), 'mcp_01234567');
  assert.equal(getMcpTokenPreview(''), '');
});

test('parseMcpScopes: 逗号分隔与数组两种形态', () => {
  assert.deepEqual(parseMcpScopes('news:read, news:write'), ['news:read', 'news:write']);
  assert.deepEqual(parseMcpScopes(['a', ' b ', '']), ['a', 'b']);
  assert.deepEqual(parseMcpScopes(null), []);
});

test('normalizeMcpScopes: 去重、白名单、非空要求', () => {
  const ok = normalizeMcpScopes(['news:read', 'news:read', 'product:read']);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.scopes, ['news:read', 'product:read']);

  const unknown = normalizeMcpScopes(['news:delete']);
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /未知的权限范围/);

  const empty = normalizeMcpScopes([]);
  assert.equal(empty.ok, false);
  assert.match(empty.error, /至少需要选择/);
});

test('mcpScopeAllows: 直接命中与蕴含关系，两族互不蕴含', () => {
  assert.equal(mcpScopeAllows(['news:read'], 'news:read'), true);
  assert.equal(mcpScopeAllows(['news:write'], 'news:read'), true, 'write 蕴含 read');
  assert.equal(mcpScopeAllows(['product:write'], 'product:read'), true);
  assert.equal(mcpScopeAllows(['news:write'], 'product:read'), false, '两族作用域不互相蕴含');
  assert.equal(mcpScopeAllows([], 'news:read'), false);
});

test('formatMcpScopes: 序列化为逗号分隔', () => {
  assert.equal(formatMcpScopes(['news:read', 'news:write']), 'news:read,news:write');
  assert.equal(formatMcpScopes('news:read, news:write'), 'news:read,news:write');
  assert.equal(formatMcpScopes([]), '');
});
