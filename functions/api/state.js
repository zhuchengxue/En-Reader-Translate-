/* Cloudflare Pages Function: 轻量跨设备进度同步端点（仅同步 JSON 状态，绝不存书籍文件体）。
 *
 * 路由：
 *   GET /api/state   — 读取云端状态（Authorization: Bearer <token>）
 *   PUT /api/state   — 与云端状态按 updatedAt 确定性合并后写入，并返回合并结果
 *
 * 配置：在 Cloudflare Pages 后台绑定 KV 命名空间，变量名设为 SYNC_KV。
 * 安全：口令仅通过 Authorization 头传递，服务端仅以其 SHA-256 哈希作为存储键。
 */
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, PUT, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};
const MIN_TOKEN_LEN = 8;
const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2MB 上限（纯 JSON 进度/书签/生词通常 < 50KB）

function jsonRes(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
  });
}

function emptyState() {
  return { version: 1, updatedAt: 0, books: {}, bookmarks: {}, vocab: {} };
}

function parseToken(request) {
  const auth = request.headers.get('Authorization') || '';
  const m = auth.match(/^Bearer\s+(.+)$/i);
  const token = m ? m[1].trim() : '';
  if (token.length < MIN_TOKEN_LEN || token.length > 128) return '';
  return token;
}

async function kvKey(token) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  const hex = Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
  return 'state:v1:' + hex;
}

function itemTs(it) {
  if (!it || typeof it !== 'object') return 0;
  return Math.max(Number(it.updatedAt) || 0, Number(it.deletedAt) || 0, Number(it.addedAt) || 0);
}

/* 确定性 LWW 合并：按单本书 / 书签 / 生词时间戳取最新，绝不丢失另一台设备的记录 */
function mergeStates(base, incoming) {
  const out = emptyState();
  const a = (base && typeof base === 'object') ? base : emptyState();
  const b = (incoming && typeof incoming === 'object') ? incoming : emptyState();

  for (const field of ['books', 'bookmarks', 'vocab']) {
    const mapA = (a[field] && typeof a[field] === 'object') ? a[field] : {};
    const mapB = (b[field] && typeof b[field] === 'object') ? b[field] : {};
    const keys = new Set([...Object.keys(mapA), ...Object.keys(mapB)]);
    for (const k of keys) {
      const va = mapA[k];
      const vb = mapB[k];
      if (!va) { out[field][k] = vb; continue; }
      if (!vb) { out[field][k] = va; continue; }
      out[field][k] = itemTs(vb) >= itemTs(va) ? vb : va;
    }
  }
  out.updatedAt = Math.max(Number(a.updatedAt) || 0, Number(b.updatedAt) || 0, Date.now());
  return out;
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (request.method !== 'GET' && request.method !== 'PUT') {
    return jsonRes({ error: 'Method not allowed' }, 405);
  }
  if (!env || !env.SYNC_KV) {
    return jsonRes({ error: '服务端未配置 SYNC_KV 命名空间' }, 503);
  }
  const token = parseToken(request);
  if (!token) {
    return jsonRes({ error: '同步口令无效（至少 ' + MIN_TOKEN_LEN + ' 位）' }, 401);
  }
  const key = await kvKey(token);

  let current = emptyState();
  try {
    const raw = await env.SYNC_KV.get(key);
    if (raw) current = JSON.parse(raw);
  } catch (e) {}

  if (request.method === 'GET') {
    return jsonRes(current, 200);
  }

  let bodyText = '';
  try { bodyText = await request.text(); } catch (e) { return jsonRes({ error: '读取请求体失败' }, 400); }
  if (bodyText.length > MAX_BODY_BYTES) {
    return jsonRes({ error: '同步数据过大（上限 2MB）' }, 413);
  }
  let incoming = null;
  try { incoming = JSON.parse(bodyText); } catch (e) { return jsonRes({ error: '无效 JSON' }, 400); }
  if (!incoming || typeof incoming !== 'object') {
    return jsonRes({ error: '无效状态对象' }, 400);
  }

  const merged = mergeStates(current, incoming);
  await env.SYNC_KV.put(key, JSON.stringify(merged));
  return jsonRes(merged, 200);
}
