/* Cloudflare Pages Function: 高可用翻译代理。
 * 多路兜底：Google (gtx) → Google (clients5) → MyMemory。
 * 路由：POST /api/translate  ->  { translatedText }
 */
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function jsonRes(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...cors, 'Content-Type': 'application/json' }
  });
}

async function viaGoogleGtx(text, from, to) {
  const url = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=' +
    encodeURIComponent(from) + '&tl=' + encodeURIComponent(to) + '&dt=t&q=' + encodeURIComponent(text.slice(0, 1000));
  const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(5000) });
  if (!r.ok) return '';
  const data = await r.json();
  return (data && Array.isArray(data[0]) ? data[0].map(seg => seg && seg[0]).join('') : '').trim();
}

async function viaGoogleClients5(text, from, to) {
  const url = 'https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=' +
    encodeURIComponent(from) + '&tl=' + encodeURIComponent(to) + '&q=' + encodeURIComponent(text.slice(0, 1000));
  const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(5000) });
  if (!r.ok) return '';
  const data = await r.json();
  if (Array.isArray(data)) {
    const first = data[0];
    if (typeof first === 'string') return first.trim();
    if (Array.isArray(first) && typeof first[0] === 'string') return first[0].trim();
  }
  return '';
}

async function viaMyMemory(text, from, to) {
  const url = 'https://api.mymemory.translated.net/get?q=' +
    encodeURIComponent(text.slice(0, 480)) + '&langpair=' + encodeURIComponent(from + '|' + to);
  const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(5000) });
  if (!r.ok) return '';
  const data = await r.json();
  if (data.responseStatus !== 200 && data.responseStatus !== '200') return '';
  const out = ((data.responseData && data.responseData.translatedText) || '').trim();
  if (!out || /MYMEMORY WARNING/i.test(out)) return '';
  return out;
}

export async function onRequest(context) {
  const request = context.request;
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (request.method !== 'POST') return new Response('Send POST {text, from, to}', { status: 405, headers: cors });

  let body = {};
  try { body = await request.json(); } catch (e) {}
  const text = (body.text || '').toString().trim();
  const from = (body.from || 'en').toString();
  const to = (body.to || 'zh-CN').toString();
  if (!text) return jsonRes({ translatedText: '' });

  for (const fn of [viaGoogleGtx, viaGoogleClients5, viaMyMemory]) {
    try {
      const translated = await fn(text, from, to);
      if (translated && translated.toLowerCase() !== text.toLowerCase()) {
        return jsonRes({ translatedText: translated });
      }
    } catch (e) {}
  }
  return jsonRes({ translatedText: '' }, 502);
}
