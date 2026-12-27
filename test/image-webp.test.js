'use strict';

/**
 * lib/image-webp.js 的单元测试。
 *
 * 覆盖：
 *   - PNG/JPG 转换后变为 .webp，长边限制 1920 且保留比例
 *   - GIF 原样保留，不转成静态首帧
 *   - 同名目标文件（如 logo.webp）会被新图覆盖
 *   - 非图片内容会报错（由中间件转成 400）
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');

const { convertFileToWebp, buildOutputName } = require('../lib/image-webp');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'image-webp-test-'));
}

function removeDir(dir) {
  // Windows ???/???????????????????????
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

test('buildOutputName: 把扩展名替换为 .webp', () => {
  assert.equal(buildOutputName('banner-123.jpg'), 'banner-123.webp');
  assert.equal(buildOutputName('logo.png'), 'logo.webp');
  assert.equal(buildOutputName('photo.webp'), 'photo.webp');
});

test('PNG 转 WebP 并按长边 1920 等比缩小', async () => {
  const tmp = makeTempDir();
  try {
    const source = path.join(tmp, 'sample.png');
    await sharp({
      create: { width: 2400, height: 1200, channels: 4, background: { r: 20, g: 100, b: 200, alpha: 0.5 } }
    }).png().toFile(source);
    const file = {
      path: source,
      filename: 'sample.png',
      originalname: 'sample.png',
      mimetype: 'image/png',
      size: fs.statSync(source).size
    };

    const result = await convertFileToWebp(file, { quality: 80 });
    assert.equal(result.converted, true);
    assert.equal(file.filename, 'sample.webp');
    assert.equal(file.mimetype, 'image/webp');
    assert.equal(file.path, path.join(tmp, 'sample.webp'));
    assert.equal(fs.existsSync(source), false);
    assert.equal(fs.existsSync(file.path), true);

    const meta = await sharp(file.path).metadata();
    assert.equal(meta.format, 'webp');
    assert.equal(meta.width, 1920);
    assert.equal(meta.height, 960);
  } finally {
    removeDir(tmp);
  }
});

test('GIF 原样保留（不丢动画）', async () => {
  const tmp = makeTempDir();
  try {
    const source = path.join(tmp, 'anim.gif');
    const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
    fs.writeFileSync(source, gif);
    const file = {
      path: source,
      filename: 'anim.gif',
      originalname: 'anim.gif',
      mimetype: 'image/gif',
      size: gif.length
    };

    const result = await convertFileToWebp(file);
    assert.equal(result.converted, false);
    assert.equal(file.filename, 'anim.gif');
    assert.equal(file.mimetype, 'image/gif');
    assert.equal(fs.existsSync(source), true);
  } finally {
    removeDir(tmp);
  }
});

test('同名目标文件（logo.webp）会被覆盖且不残留旧图', async () => {
  const tmp = makeTempDir();
  try {
    const existing = path.join(tmp, 'logo.webp');
    await sharp({ create: { width: 10, height: 10, channels: 3, background: { r: 0, g: 0, b: 0 } } }).webp().toFile(existing);
    const source = path.join(tmp, 'logo.png');
    await sharp({ create: { width: 40, height: 20, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } } }).png().toFile(source);
    const file = { path: source, filename: 'logo.png', originalname: 'logo.png', mimetype: 'image/png', size: fs.statSync(source).size };

    const result = await convertFileToWebp(file);
    assert.equal(result.converted, true);
    assert.equal(file.filename, 'logo.webp');
    assert.equal(fs.existsSync(source), false);
    const meta = await sharp(existing).metadata();
    assert.equal(meta.width, 40);
    assert.equal(meta.height, 20);
  } finally {
    removeDir(tmp);
  }
});

test('伪装成图片的文本文件转换失败', async () => {
  const tmp = makeTempDir();
  try {
    const source = path.join(tmp, 'fake.png');
    fs.writeFileSync(source, 'not an image');
    const file = { path: source, filename: 'fake.png', originalname: 'fake.png', mimetype: 'image/png', size: 12 };
    await assert.rejects(() => convertFileToWebp(file), /图片转换失败/);
  } finally {
    removeDir(tmp);
  }
});