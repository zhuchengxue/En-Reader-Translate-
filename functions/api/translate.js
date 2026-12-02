/* Cloudflare Pages Function: 高可用翻译/查词代理。
 * 策略：
 *  - 英文单词：优先有道词典建议接口（免 Key、无 CF IP 限流、真词典释义、~80ms），未命中时回退多路机翻；
 *  - 句子/短语：并行竞速 Google (gtx) / Google (clients5) / MyMemory。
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

async function viaYoudaoDict(word) {
  const url = 'https://dict.youdao.com/suggest?num=1&doctype=json&q=' + encodeURIComponent(word);
  const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(3000) });
  if (!r.ok) throw new Error('yd ' + r.status);
  const data = await r.json();
  const entry = data && data.data && Array.isArray(data.data.entries) ? data.data.entries[0] : null;
  if (!entry || !entry.explain) throw new Error('yd empty');
  // 确认词头匹配（忽略大小写），避免拼写相近的错词
  if (entry.entry && entry.entry.toLowerCase() !== word.toLowerCase()) throw new Error('yd mismatch');
  return String(entry.explain).trim();
}

async function viaGoogleGtx(text, from, to) {
  const url = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=' +
    encodeURIComponent(from) + '&tl=' + encodeURIComponent(to) + '&dt=t&q=' + encodeURIComponent(text.slice(0, 1000));
  const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error('gtx ' + r.status);
  const data = await r.json();
  const out = (data && Array.isArray(data[0]) ? data[0].map(seg => seg && seg[0]).join('') : '').trim();
  if (!out || out.toLowerCase() === text.toLowerCase()) throw new Error('gtx empty');
  return out;
}

async function viaGoogleClients5(text, from, to) {
  const url = 'https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=' +
    encodeURIComponent(from) + '&tl=' + encodeURIComponent(to) + '&q=' + encodeURIComponent(text.slice(0, 1000));
  const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error('c5 ' + r.status);
  const data = await r.json();
  let out = '';
  if (Array.isArray(data)) {
    const first = data[0];
    if (typeof first === 'string') out = first.trim();
    else if (Array.isArray(first) && typeof first[0] === 'string') out = first[0].trim();
  }
  if (!out || out.toLowerCase() === text.toLowerCase()) throw new Error('c5 empty');
  return out;
}

async function viaMyMemory(text, from, to) {
  const url = 'https://api.mymemory.translated.net/get?q=' +
    encodeURIComponent(text.slice(0, 480)) + '&langpair=' + encodeURIComponent(from + '|' + to) + '&de=enreader@yd.bot.cd';
  const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(6000) });
  if (!r.ok) throw new Error('mm ' + r.status);
  const data = await r.json();
  if (data.responseStatus !== 200 && data.responseStatus !== '200') throw new Error('mm ' + data.responseStatus);
  const out = ((data.responseData && data.responseData.translatedText) || '').trim();
  if (!out || /MYMEMORY WARNING/i.test(out) || out.toLowerCase() === text.toLowerCase()) throw new Error('mm invalid');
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

  // 英文单词查词：优先有道真词典释义（不受 Cloudflare IP 机翻限流影响）
  const isSingleWord = /^en/i.test(from) && /^zh/i.test(to) && /^[A-Za-z][A-Za-z'’-]{0,38}$/.test(text);
  if (isSingleWord) {
    try {
      const explain = await viaYoudaoDict(text);
      if (explain) return jsonRes({ translatedText: explain });
    } catch (e) {}
  }

  try {
    const translated = await Promise.any([
      viaGoogleGtx(text, from, to),
      viaGoogleClients5(text, from, to),
      viaMyMemory(text, from, to)
    ]);
    return jsonRes({ translatedText: translated });
  } catch (e) {
    return jsonRes({ translatedText: '' }, 502);
  }
}
