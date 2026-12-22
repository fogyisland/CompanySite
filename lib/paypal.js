'use strict';

/**
 * PayPal Webhook 签名验证：拉取官方证书（缓存 1h）、CRC32 拼串、RSA 验签。
 *
 * 从 server.js 抽出（拆分巨型单体）。只依赖 https / crypto / 环境变量。
 */

const https = require('https');
const crypto = require('crypto');

// ============ PayPal Webhook 签名验证 ============
// 修复 S2：原代码 TODO 未做签名校验，攻击者可伪造 CHECKOUT.ORDER.COMPLETED
// 把任意订单标 paid + 生成激活码 + 发邮件。修复策略：
//   1. fetch cert from PAYPAL-CERT-URL (cached 1h, 仅允许 PayPal CDN 域名)
//   2. CRC32(raw body) → expected = `${transmissionId}|${transmissionTime}|${webhookId}|${crc}`
//   3. RSA verify 签名（authAlgo 由 PayPal header 指定）

function crc32(buf) {
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (0xEDB88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

const paypalCertCache = new Map();
const PAYPAL_CERT_CACHE_TTL = 60 * 60 * 1000;

function fetchPayPalCert(certUrl) {
  const cached = paypalCertCache.get(certUrl);
  if (cached && Date.now() - cached.fetchedAt < PAYPAL_CERT_CACHE_TTL) {
    return Promise.resolve(cached.cert);
  }
  return new Promise((resolve, reject) => {
    const req = https.get(certUrl, res => {
      if (res.statusCode !== 200) {
        return reject(new Error(`PayPal cert fetch HTTP ${res.statusCode}`));
      }
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        paypalCertCache.set(certUrl, { cert: data, fetchedAt: Date.now() });
        resolve(data);
      });
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('PayPal cert fetch timeout')));
  });
}

async function verifyPayPalWebhook(headers, rawBody) {
  const webhookId = process.env.PAYPAL_WEBHOOK_ID;
  if (!webhookId) {
    return { valid: false, error: 'PAYPAL_WEBHOOK_ID not configured' };
  }
  const transmissionId = headers['paypal-transmission-id'];
  const transmissionTime = headers['paypal-transmission-time'];
  const transmissionSig = headers['paypal-transmission-sig'];
  const certUrl = headers['paypal-cert-url'];
  const authAlgo = headers['paypal-auth-algo'];
  if (!transmissionId || !transmissionTime || !transmissionSig || !certUrl || !authAlgo) {
    return { valid: false, error: 'Missing required PayPal verification headers' };
  }
  // 仅信任 PayPal 官方 CDN 域名，避免 certUrl SSRF
  if (!/^https:\/\/(api\.(?:sandbox\.)?paypal\.com\/cgi-bin\/certs\.cgi|paypal\.com\/cgi-bin\/certs\.cgi)/.test(certUrl)) {
    return { valid: false, error: 'Cert URL not from trusted PayPal domain' };
  }
  let cert;
  try {
    cert = await fetchPayPalCert(certUrl);
  } catch (e) {
    return { valid: false, error: `Cert fetch failed: ${e.message}` };
  }
  const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody);
  const crc = crc32(bodyBuf);
  const expected = `${transmissionId}|${transmissionTime}|${webhookId}|${crc}`;
  try {
    const verifier = crypto.createVerify(authAlgo);
    verifier.update(expected);
    const sigBuf = Buffer.from(transmissionSig, 'base64');
    const isValid = verifier.verify(cert, sigBuf);
    return { valid: isValid, error: isValid ? null : 'Signature mismatch' };
  } catch (e) {
    return { valid: false, error: `Verify error: ${e.message}` };
  }
}

module.exports = {
  crc32,
  fetchPayPalCert,
  verifyPayPalWebhook
};
