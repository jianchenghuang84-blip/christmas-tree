#!/usr/bin/env node
/**
 * 個人收款碼專用・一秒簽發防偽聖誕禮物連結工具（ECDSA P-256）
 *
 * 用法一（直接貼上買家傳來的 XMAS_ORDER:... 字串）：
 *   node scripts/sign_gift.mjs "XMAS_ORDER:eyJ2IjoxLC..."
 *
 * 用法二（手動指定欄位快速發卡）：
 *   node scripts/sign_gift.mjs --to 小美 --from 阿明 --sku bundle_all --msg "聖誕快樂" --sec "其實最幸運的是遇見你"
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PRIV_KEY_PATH = path.join(process.env.HOME || '', '.config/christmas-tree/ecdsa-private.jwk');
const SITE_URL = process.env.XMAS_SITE_URL || 'https://jianchenghuang84-blip.github.io/christmas-tree/';

const SKU_GIFTS = {
  bundle_all: ['snow_name', 'heartbeat_secret', 'aurora_meteor'],
  snow_name: ['snow_name'],
  heartbeat_secret: ['heartbeat_secret'],
  aurora_meteor: ['aurora_meteor']
};

function toB64u(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64u(str) {
  const std = str.replace(/-/g, '+').replace(/_/g, '/');
  const pad = std + '==='.slice((std.length + 3) % 4);
  return Buffer.from(pad, 'base64');
}

function signPayload(payloadObj) {
  if (!fs.existsSync(PRIV_KEY_PATH)) {
    throw new Error('找不到私鑰：' + PRIV_KEY_PATH);
  }
  const jwk = JSON.parse(fs.readFileSync(PRIV_KEY_PATH, 'utf8'));
  const privKey = crypto.createPrivateKey({ key: jwk, format: 'jwk' });
  const clean = {
    v: 1,
    to: String(payloadObj.to || '').trim().slice(0, 16),
    from: String(payloadObj.from || '').trim().slice(0, 16),
    msg: String(payloadObj.msg || '').trim().slice(0, 80),
    gifts: Array.isArray(payloadObj.gifts) && payloadObj.gifts.length
      ? payloadObj.gifts.filter(g => ['snow_name', 'heartbeat_secret', 'aurora_meteor'].includes(g))
      : (SKU_GIFTS[payloadObj.sku] || SKU_GIFTS.bundle_all),
    sec: String(payloadObj.sec || '').trim().slice(0, 48),
    th: ['gold', 'ice', 'ruby', 'aurora'].includes(payloadObj.th) ? payloadObj.th : 'gold',
    w: Array.isArray(payloadObj.w) ? payloadObj.w.slice(0, 8).map(x => String(x).slice(0, 46)) : [],
    oid: String(payloadObj.oid || 'XMAS-MANUAL').slice(0, 20)
  };
  const payloadBytes = Buffer.from(JSON.stringify(clean), 'utf8');
  const sigBytes = crypto.sign('sha256', payloadBytes, { key: privKey, dsaEncoding: 'ieee-p1363' });
  const token = `${toB64u(payloadBytes)}.${toB64u(sigBytes)}`;
  return { clean, token, url: `${SITE_URL.replace(/#.*$/, '')}#g=${token}` };
}

function parseArgs(argv) {
  const joined = argv.join(' ');
  const m = joined.match(/XMAS_ORDER:([A-Za-z0-9_-]+)/);
  if (m) {
    return JSON.parse(fromB64u(m[1]).toString('utf8'));
  }
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--') && i + 1 < argv.length) {
      out[a.slice(2)] = argv[++i];
    }
  }
  if (!out.to && !out.from) {
    console.error('用法：node scripts/sign_gift.mjs "XMAS_ORDER:..." 或 --to 小美 --from 阿明 --sku bundle_all --msg "..." --sec "..."');
    process.exit(1);
  }
  return out;
}

if (require.main === module) {
  const input = parseArgs(process.argv.slice(2));
  const { clean, url } = signPayload(input);
  console.log('\n✦ 已簽發正版防偽聖誕禮物連結（ECDSA P-256）：');
  console.log('  訂單編號：', clean.oid);
  console.log('  收件人　：', clean.to, '← 寄件人：', clean.from);
  console.log('  解鎖特效：', clean.gifts.join(', '));
  console.log('\n--- 直接複製以下文字回傳給買家 ---');
  console.log(`你的聖誕樹禮物已封存完成 ✦ 直接把這條專屬連結發給 ${clean.to || '對方'}，12 月 25 日 00:00 會自動解鎖全部限定特效：\n${url}`);
  console.log('----------------------------------\n');
}

module.exports = { signPayload };
