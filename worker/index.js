/**
 * Cloudflare Worker：Stripe Checkout（支付寶 / Apple Pay / 信用卡）＋ ECDSA P-256 防偽簽章
 *
 * 部署前準備：
 *   1. wrangler kv namespace create GIFT_ORDERS  （把 id 填進 wrangler.toml）
 *   2. wrangler secret put STRIPE_SECRET_KEY     （sk_live_... 或 sk_test_...）
 *   3. wrangler secret put ECDSA_PRIVATE_JWK     （貼上 ~/.config/christmas-tree/ecdsa-private.jwk 完整 JSON）
 *   4. wrangler deploy
 */

const SKU_CATALOG = {
  bundle_all:       { cnyFen: 1990, name: '冬夜星光聖誕樹・整夜全包禮盒（3 款特效）', gifts: ['snow_name', 'heartbeat_secret', 'aurora_meteor'] },
  snow_name:        { cnyFen: 990,  name: '冬夜星光聖誕樹・雪停的三秒（名字漫天）', gifts: ['snow_name'] },
  heartbeat_secret: { cnyFen: 990,  name: '冬夜星光聖誕樹・沒說出口的那句（心跳暗語）', gifts: ['heartbeat_secret'] },
  aurora_meteor:    { cnyFen: 990,  name: '冬夜星光聖誕樹・極光雙子流星雨（署名星燈）', gifts: ['aurora_meteor'] }
};

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin || '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  };
}

function jsonResp(obj, status = 200, origin = '*') {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders(origin) }
  });
}

function bytesToB64u(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function signGiftPayload(payloadObj, privateJwkStr) {
  const jwk = JSON.parse(privateJwkStr);
  const privKey = await crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  );
  const payloadBytes = new TextEncoder().encode(JSON.stringify(payloadObj));
  const sigBuf = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privKey, payloadBytes);
  return `${bytesToB64u(payloadBytes)}.${bytesToB64u(new Uint8Array(sigBuf))}`;
}

async function stripeRequest(env, endpoint, formParams = null) {
  const opts = {
    method: formParams ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` }
  };
  if (formParams) {
    opts.headers['Content-Type'] = 'application/x-www-form-urlencoded';
    opts.body = new URLSearchParams(formParams).toString();
  }
  const resp = await fetch(`https://api.stripe.com/v1/${endpoint}`, opts);
  const data = await resp.json();
  if (!resp.ok) throw new Error(data?.error?.message || `Stripe HTTP ${resp.status}`);
  return data;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '*';
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    try {
      // 1) 建立 Stripe Checkout Session（價格完全由後端 SKU_CATALOG 寫死）
      if (url.pathname === '/api/checkout' && request.method === 'POST') {
        const body = await request.json();
        const draft = body.draft || {};
        const sku = SKU_CATALOG[draft.sku] ? draft.sku : 'bundle_all';
        const item = SKU_CATALOG[sku];
        const oid = String(draft.oid || ('XMAS-' + crypto.randomUUID().slice(0, 4).toUpperCase())).slice(0, 20);

        const cleanPayload = {
          v: 1,
          to: String(draft.to || '你').trim().slice(0, 16),
          from: String(draft.from || '我').trim().slice(0, 16),
          msg: String(draft.msg || '').trim().slice(0, 80),
          gifts: item.gifts,
          sec: item.gifts.includes('heartbeat_secret') ? String(draft.sec || '').trim().slice(0, 48) : '',
          th: ['gold', 'ice', 'ruby', 'aurora'].includes(draft.th) ? draft.th : 'gold',
          w: Array.isArray(draft.w) ? draft.w.slice(0, 8).map(x => String(x).slice(0, 46)) : [],
          oid
        };

        const returnUrl = String(body.returnUrl || 'https://jianchenghuang84-blip.github.io/christmas-tree/').split('#')[0].split('?')[0];
        const params = {
          mode: 'payment',
          'payment_method_types[0]': 'alipay',
          'payment_method_types[1]': 'card',
          'line_items[0][quantity]': '1',
          'line_items[0][price_data][currency]': 'cny',
          'line_items[0][price_data][unit_amount]': String(item.cnyFen),
          'line_items[0][price_data][product_data][name]': item.name,
          success_url: `${returnUrl}?session_id={CHECKOUT_SESSION_ID}`,
          cancel_url: returnUrl,
          'metadata[oid]': oid
        };

        const session = await stripeRequest(env, 'checkout/sessions', params);
        // 暫存訂單草稿 7 天，支援跳轉領取與取件碼找回
        await env.GIFT_ORDERS.put(`sid:${session.id}`, JSON.stringify(cleanPayload), { expirationTtl: 604800 });
        await env.GIFT_ORDERS.put(`oid:${oid}`, JSON.stringify({ sessionId: session.id, payload: cleanPayload }), { expirationTtl: 604800 });
        return jsonResp({ url: session.url, oid, sessionId: session.id }, 200, origin);
      }

      // 2) 付款成功後向 Stripe 驗證 payment_status === 'paid' 並簽發 ECDSA 防偽連結
      if (url.pathname === '/api/claim' && request.method === 'GET') {
        const sid = url.searchParams.get('session_id') || '';
        if (!sid) return jsonResp({ error: '缺少 session_id' }, 400, origin);

        const raw = await env.GIFT_ORDERS.get(`sid:${sid}`);
        if (!raw) return jsonResp({ error: '找不到對應的訂單草稿' }, 404, origin);
        const payload = JSON.parse(raw);

        const session = await stripeRequest(env, `checkout/sessions/${encodeURIComponent(sid)}`);
        if (session.payment_status !== 'paid') {
          return jsonResp({ error: '訂單尚未完成付款' }, 402, origin);
        }

        const token = await signGiftPayload(payload, env.ECDSA_PRIVATE_JWK);
        await env.GIFT_ORDERS.put(`token:${payload.oid}`, token, { expirationTtl: 2592000 });
        return jsonResp({ token, oid: payload.oid }, 200, origin);
      }

      // 3) 防掉單：用取件碼找回已付款的防偽連結
      if (url.pathname === '/api/lookup' && request.method === 'GET') {
        const oid = (url.searchParams.get('oid') || '').trim().toUpperCase();
        if (!oid) return jsonResp({ error: '缺少取件碼' }, 400, origin);

        const cachedToken = await env.GIFT_ORDERS.get(`token:${oid}`);
        if (cachedToken) return jsonResp({ token: cachedToken, oid }, 200, origin);

        const raw = await env.GIFT_ORDERS.get(`oid:${oid}`);
        if (!raw) return jsonResp({ error: '查無此取件碼' }, 404, origin);
        const { sessionId, payload } = JSON.parse(raw);
        const session = await stripeRequest(env, `checkout/sessions/${encodeURIComponent(sessionId)}`);
        if (session.payment_status !== 'paid') {
          return jsonResp({ error: '此訂單尚未完成付款' }, 402, origin);
        }
        const token = await signGiftPayload(payload, env.ECDSA_PRIVATE_JWK);
        await env.GIFT_ORDERS.put(`token:${oid}`, token, { expirationTtl: 2592000 });
        return jsonResp({ token, oid }, 200, origin);
      }

      return jsonResp({ error: 'Not Found' }, 404, origin);
    } catch (err) {
      return jsonResp({ error: err?.message || '伺服器忙碌中' }, 500, origin);
    }
  }
};
