'use strict';

/**
 * 图片上传后处理：把 JPG / PNG / 静态 WebP 自动转成 WebP。
 *
 * 设计要点：
 *   - 统一走服务端转换，后台页面、初始化向导、桌面端/API 直传都会生效；
 *   - GIF 与动态 WebP 原样保留，避免把动画转成静态首帧；
 *   - 长边限制 1920px、质量 82，够用且显著减小体积；
 *   - 转换失败要清理临时文件并返回 400，不能留下坏图或静默放过；
 *   - 透明 PNG 的 alpha 由 WebP 原生保留。
 *
 * 依赖 sharp（在 package.json 声明，服务器需 npm install）。
 */

const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

// 关闭文件描述符缓存：转换成功后要立刻删除原文件，
// Windows 上若 sharp 仍持有旧文件句柄会触发 EPERM，导致原图残留。
sharp.cache({ files: 0 });

const DEFAULT_MAX_EDGE = 1920;
const DEFAULT_QUALITY = 82;
const DEFAULT_EFFORT = 4;
/** 解码上限：约 64MP，防止超大图片把进程内存吃满。 */
const MAX_INPUT_PIXELS = 64 * 1024 * 1024;

/** 动态图/动画豁免转换的格式。 */
const SKIP_FORMATS = new Set(['gif']);

function buildOutputName(originalFilename) {
  const ext = path.extname(originalFilename || '');
  const base = path.basename(originalFilename || 'image', ext);
  return base + '.webp';
}

/**
 * 把单个 multer 文件对象转换为 WebP（原地修改 file 对象）。
 *
 * @param {{path: string, filename: string, originalname?: string, mimetype?: string, size?: number}} file
 * @param {{maxEdge?: number, quality?: number, effort?: number}} [options]
 * @returns {Promise<{converted: boolean, skippedReason?: string, filename: string, path: string, size: number, width?: number, height?: number}>}
 */
async function convertFileToWebp(file, options = {}) {
  if (!file || !file.path || !file.filename) {
    throw new Error('无效的上传文件对象');
  }
  const maxEdge = Number(options.maxEdge) > 0 ? Number(options.maxEdge) : DEFAULT_MAX_EDGE;
  const quality = Number(options.quality) > 0 ? Number(options.quality) : DEFAULT_QUALITY;
  const effort = Number(options.effort) >= 0 ? Number(options.effort) : DEFAULT_EFFORT;

  let metadata;
  try {
    metadata = await sharp(file.path, {
      animated: false,
      limitInputPixels: MAX_INPUT_PIXELS
    }).metadata();
  } catch (error) {
    throw new Error('图片转换失败: ' + error.message);
  }

  // 动画图片不转换：GIF/动态 WebP 保留原文件与动画帧。
  const isAnimated = Number(metadata.pages || 1) > 1;
  const format = String(metadata.format || '').toLowerCase();
  if (SKIP_FORMATS.has(format) || isAnimated) {
    file.convertedToWebp = false;
    return {
      converted: false,
      skippedReason: isAnimated ? 'animated' : format,
      filename: file.filename,
      path: file.path,
      size: file.size || (fs.existsSync(file.path) ? fs.statSync(file.path).size : 0),
      width: metadata.width,
      height: metadata.height
    };
  }

  const dir = path.dirname(file.path);
  const targetFilename = buildOutputName(file.filename);
  const targetPath = path.join(dir, targetFilename);
  const tempFilename = '.convert-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.webp';
  const tempPath = path.join(dir, tempFilename);

  let outputInfo;
  try {
    outputInfo = await sharp(file.path, {
      animated: false,
      limitInputPixels: MAX_INPUT_PIXELS
    })
      .rotate()
      .resize({
        width: maxEdge,
        height: maxEdge,
        fit: 'inside',
        withoutEnlargement: true
      })
      .webp({ quality, effort })
      .toFile(tempPath);
  } catch (error) {
    try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath); } catch (_) { /* 清理失败不掩盖原始错误 */ }
    throw new Error('图片转换失败: ' + error.message);
  }

  try {
    // 目标文件可能是上一张同名图（如 logo.webp）或原文件本身就是 .webp。
    if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath);
    fs.renameSync(tempPath, targetPath);
    if (path.resolve(file.path) !== path.resolve(targetPath)) {
      try { fs.unlinkSync(file.path); } catch (_) { /* 原文件清理失败不影响新图使用 */ }
    }
  } catch (error) {
    try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath); } catch (_) { /* 清理失败不掩盖原始错误 */ }
    throw new Error('图片转换写入失败: ' + error.message);
  }

  const stat = fs.statSync(targetPath);
  file.filename = targetFilename;
  file.path = targetPath;
  file.mimetype = 'image/webp';
  file.size = stat.size;
  file.convertedToWebp = true;

  return {
    converted: true,
    filename: targetFilename,
    path: targetPath,
    size: stat.size,
    width: outputInfo.width,
    height: outputInfo.height
  };
}

/**
 * Express 中间件：转换本次请求里的上传图片（multer 之后、路由处理之前）。
 * 失败时删除已落盘文件并返回 400，避免把损坏/伪装成图片的文件留在 public/uploads。
 *
 * @param {{maxEdge?: number, quality?: number, effort?: number}} [options]
 */
function convertUploadsToWebp(options = {}) {
  return async (req, res, next) => {
    const files = [];
    if (req.file) files.push(req.file);
    if (Array.isArray(req.files)) {
      files.push(...req.files);
    } else if (req.files && typeof req.files === 'object') {
      for (const list of Object.values(req.files)) {
        if (Array.isArray(list)) files.push(...list);
      }
    }
    if (!files.length) return next();

    try {
      for (const file of files) {
        await convertFileToWebp(file, options);
      }
      return next();
    } catch (error) {
      for (const file of files) {
        try {
          if (file && file.path && fs.existsSync(file.path)) fs.unlinkSync(file.path);
        } catch (_) { /* 清理失败只记日志 */ }
      }
      console.error('[image-webp] 图片转换失败:', error.message);
      return res.status(400).json({ error: '图片转换失败：请上传有效的 JPG / PNG / WebP / GIF 图片' });
    }
  };
}

module.exports = {
  DEFAULT_MAX_EDGE,
  DEFAULT_QUALITY,
  DEFAULT_EFFORT,
  convertFileToWebp,
  convertUploadsToWebp,
  buildOutputName
};