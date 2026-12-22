'use strict';

/**
 * lib/env-file.js 的单元测试。
 *
 * 关键：所有落盘测试都在系统临时目录里进行，绝不触碰真实的 .env
 * （里面躺着生产数据库口令）。这正是 env-file 所有函数都接受 filePath 参数的原因。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  quoteValue,
  buildEnvContent,
  readEnvFile,
  extractRawAssignments,
  writeEnvFile,
  restoreEnvFile,
  generateSecret,
  generateHexToken
} = require('../lib/env-file');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'env-file-test-'));
}

test('quoteValue: 默认单引号，dotenv 无损', () => {
  assert.equal(quoteValue('plain'), "'plain'");
  assert.equal(quoteValue('p@ss#word=1 with space'), "'p@ss#word=1 with space'");
  assert.equal(quoteValue(undefined), "''");
});

test('quoteValue: 含单引号或换行时退到双引号分支', () => {
  const withQuote = quoteValue("it's");
  assert.equal(withQuote, '"it\'s"');
  const withBreak = quoteValue('line1\nline2');
  assert.equal(withBreak, '"line1\\nline2"');
});

test('buildEnvContent: header 数组逐行成注释，分组与 rawLine 保留', () => {
  const content = buildEnvContent(
    [
      { key: 'A', value: '1' },
      { key: 'RAW', rawLine: 'RAW=keep-me-verbatim' },
      { key: 'B', value: '2', group: 'Group' }
    ],
    { header: ['line one', 'line two'] }
  );
  assert.match(content, /^# line one\n# line two\n/);
  assert.match(content, /A='1'/);
  assert.match(content, /RAW=keep-me-verbatim/);
  assert.match(content, /# ===== Group =====/);
  assert.match(content, /B='2'/);
});

test('writeEnvFile + readEnvFile: 往返一致，覆盖前生成备份', () => {
  const dir = makeTempDir();
  const file = path.join(dir, '.env');
  try {
    const first = writeEnvFile("A='1'\n", { filePath: file });
    assert.equal(first.ok, true);
    assert.equal(first.backupPath, null, '首次写入无旧文件可备份');

    const second = writeEnvFile("A='2'\n", { filePath: file });
    assert.equal(second.ok, true);
    assert.equal(second.backupPath, file + '.bak');
    assert.equal(fs.readFileSync(file + '.bak', 'utf8'), "A='1'\n");

    const read = readEnvFile(file);
    assert.equal(read.exists, true);
    assert.equal(read.values.A, '2');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readEnvFile: 文件不存在时返回 exists=false', () => {
  const dir = makeTempDir();
  try {
    const read = readEnvFile(path.join(dir, 'nope.env'));
    assert.deepEqual(read, { exists: false, values: {}, content: '', error: null });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('restoreEnvFile: 恢复原文；previousContent=null 时删除文件', () => {
  const dir = makeTempDir();
  const file = path.join(dir, '.env');
  try {
    writeEnvFile("K='good'\n", { filePath: file });
    writeEnvFile("K='bad'\n", { filePath: file });

    const restored = restoreEnvFile("K='good'\n", file);
    assert.equal(restored.ok, true);
    assert.equal(fs.readFileSync(file, 'utf8'), "K='good'\n");

    const removed = restoreEnvFile(null, file);
    assert.equal(removed.ok, true);
    assert.equal(fs.existsSync(file), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('extractRawAssignments: 跳过注释，同名键取第一行', () => {
  const content = [
    '# KEY0=commented-out',
    "KEY1='a'",
    'export KEY2=raw-value',
    "KEY1='second-ignored'"
  ].join('\n');
  const found = extractRawAssignments(content, null);
  assert.deepEqual(found, [
    { key: 'KEY1', line: "KEY1='a'" },
    { key: 'KEY2', line: 'export KEY2=raw-value' }
  ]);
  const filtered = extractRawAssignments(content, ['KEY2']);
  assert.deepEqual(filtered, [{ key: 'KEY2', line: 'export KEY2=raw-value' }]);
});

test('generateSecret / generateHexToken: 长度正确且每次不同', () => {
  const secretA = generateSecret();
  const secretB = generateSecret();
  assert.equal(secretA.length, 64, '48 字节 base64 = 64 字符');
  assert.notEqual(secretA, secretB);

  const tokenA = generateHexToken();
  const tokenB = generateHexToken();
  assert.equal(tokenA.length, 64, '32 字节 hex = 64 字符');
  assert.match(tokenA, /^[0-9a-f]{64}$/);
  assert.notEqual(tokenA, tokenB);
});
