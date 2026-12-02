/* 本地开发/日常使用服务器（双栈 IPv4+IPv6，默认端口 9000）。
 * 关键：所有响应带 Cache-Control: no-cache —— 强制浏览器每次向服务器校验，
 * 杜绝 Edge 的「启发式 HTTP 缓存」拿旧 JS 不放（Chrome 正常 / Edge 坏 的根因）。
 * python -m http.server 不发缓存头，已弃用，请用本文件或 start-server.bat。 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { webcrypto, createHash } = require('crypto');
const ROOT = path.resolve(__dirname, '..');
const PORT = process.env.PORT || 9000;
const MIME = { '.html':'text/html; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.css':'text/css; charset=utf-8', '.json':'application/json', '.txt':'text/plain; charset=utf-8', '.png':'image/png', '.jpg':'image/jpeg', '.svg':'image/svg+xml', '.woff':'font/woff', '.woff2':'font/woff2' };

/* 本地开发用的 /api/redeem：用真实私钥给任意合法格式兑换码签名，方便浏览器端实测激活流程。
 * ⚠️ 仅供本地开发/测试，绝不随 Cloudflare Pages 部署（生产由 functions/api/redeem.js 走 KV 校验）。 */
async function handleRedeem(req, res) {
  if (req.method !== 'POST') { res.writeHead(405); res.end('POST only'); return; }
  let body = {};
  try { body = JSON.parse(await readBody(req)); } catch (e) {}
  const code = (body.code || '').toString().trim().toUpperCase().replace(/\s+/g, '');
  const dev = (body.dev || '').toString().slice(0, 64);
  const cors = { 'Access-Control-Allow-Origin':'*', 'Content-Type':'application/json' };
  if (!/^ENRD-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code) || !dev) {
    res.writeHead(400, cors); res.end(JSON.stringify({ error: '兑换码格式不正确' })); return;
  }
  let privJwk;
  try { privJwk = JSON.parse(fs.readFileSync(path.join(ROOT, 'worker', 'keys.private.txt'), 'utf8')); }
  catch (e) { res.writeHead(500, cors); res.end(JSON.stringify({ error: '本地未找到私钥 worker/keys.private.txt' })); return; }
  const priv = await webcrypto.subtle.importKey('jwk', privJwk, { name: 'Ed25519' }, false, ['sign']);
  const payload = { code, dev, iat: Date.now(), exp: Date.now() + 600 * 30 * 864e5 };
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = Buffer.from(await webcrypto.subtle.sign({ name: 'Ed25519' }, priv, Buffer.from(data, 'utf8'))).toString('base64url');
  res.writeHead(200, cors); res.end(JSON.stringify({ token: data + '.' + sig }));
}
function readBody(req) {
  return new Promise((res, rej) => { let b = ''; req.on('data', c => b += c); req.on('end', () => res(b)); req.on('error', rej); });
}

/* 古腾堡代理：浏览器直连 gutenberg.org 会被 CORS 拦截；主站 503 维护时自动切官方高速镜像，
 * 并优先拉取轻量无图 EPUB（pg<id>.epub，约 300-600KB），与生产 functions/api/gutenberg.js 一致。 */
const GUTEN_ALLOW = ['gutendex.com', 'www.gutenberg.org', 'gutenberg.org', 'gutenberg.pglaf.org', 'aleph.pglaf.org', 'gutenberg.nabasny.com', 'gutenberg.reader.bible'];
const GUTEN_MIRRORS = ['https://gutenberg.pglaf.org', 'https://gutenberg.nabasny.com', 'https://aleph.pglaf.org', 'https://www.gutenberg.org'];
function buildGutenCandidates(target) {
  const u = new URL(target);
  if (u.hostname === 'gutendex.com') return [target];
  const p = u.pathname;
  const m = p.match(/\/(?:ebooks|cache\/epub)\/(\d+)/);
  if (!m) return [target];
  const id = m[1];
  const list = [];
  if (/\.epub/i.test(p)) {
    for (const h of GUTEN_MIRRORS) list.push(`${h}/cache/epub/${id}/pg${id}.epub`);
    for (const h of GUTEN_MIRRORS.slice(0, 3)) list.push(`${h}/cache/epub/${id}/pg${id}-images-3.epub`);
    list.push(target);
  } else if (/\.txt/i.test(p)) {
    for (const h of GUTEN_MIRRORS) list.push(`${h}/cache/epub/${id}/pg${id}.txt`);
    list.push(target);
  } else if (/\.(?:jpe?g|png|webp)$/i.test(p) && p.startsWith('/cache/epub/')) {
    for (const h of GUTEN_MIRRORS) list.push(`${h}${p}`);
    list.push(target);
  } else {
    list.push(target);
  }
  return [...new Set(list)];
}
async function handleGutenberg(req, res) {
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS' };
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return; }
  const target = new URL(req.url, 'http://localhost').searchParams.get('url');
  if (!target) { res.writeHead(400, cors); res.end('missing url'); return; }
  let host;
  try { host = new URL(target).hostname; } catch (e) { res.writeHead(400, cors); res.end('bad url'); return; }
  if (!GUTEN_ALLOW.includes(host)) { res.writeHead(403, cors); res.end('host not allowed'); return; }
  try {
    const isSearch = host === 'gutendex.com';
    const candidates = isSearch ? [target, target] : buildGutenCandidates(target);
    const timeoutMs = isSearch ? 25000 : 15000;
    let r = null, lastErr = null;
    for (const url of candidates) {
      try {
        r = await fetch(url, {
          redirect: 'follow',
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' },
          signal: AbortSignal.timeout(timeoutMs)
        });
        if (r.ok && r.body) break;
        lastErr = new Error('upstream ' + r.status);
        r = null;
      } catch (e) { lastErr = e; r = null; }
    }
    if (!r || !r.ok) { res.writeHead(502, cors); res.end('upstream error: ' + (lastErr && lastErr.message)); return; }
    const ct = r.headers.get('content-type') || 'application/octet-stream';
    const len = r.headers.get('content-length');
    const headers = { ...cors, 'Content-Type': ct, 'Cache-Control': 'public, max-age=3600' };
    if (len) {
      if (Number(len) > 60 * 1024 * 1024) { res.writeHead(413, cors); res.end('too large'); return; }
      headers['Content-Length'] = len;
    }
    res.writeHead(200, headers);
    const nodeStream = Readable.fromWeb(r.body);
    nodeStream.on('error', () => { try { res.destroy(); } catch (e) {} });
    nodeStream.pipe(res);
  } catch (e) {
    res.writeHead(502, cors); res.end('fetch failed');
  }
}

/* 本地开发用的 /api/state：与生产 functions/api/state.js 保持一致的 Bearer 鉴权 + LWW 合并逻辑，
 * 持久化到 .workbuddy/state-dev.json（已在 .gitignore），方便本地/局域网多设备实测。 */
const DEV_STATE_FILE = path.join(ROOT, '.workbuddy', 'state-dev.json');
function loadDevStates() {
  try { return JSON.parse(fs.readFileSync(DEV_STATE_FILE, 'utf8')); } catch (e) { return {}; }
}
function saveDevStates(map) {
  try {
    fs.mkdirSync(path.dirname(DEV_STATE_FILE), { recursive: true });
    fs.writeFileSync(DEV_STATE_FILE, JSON.stringify(map), 'utf8');
  } catch (e) {}
}
function emptyState() { return { version: 1, updatedAt: 0, books: {}, bookmarks: {}, vocab: {} }; }
function itemTs(it) {
  if (!it || typeof it !== 'object') return 0;
  return Math.max(Number(it.updatedAt) || 0, Number(it.deletedAt) || 0, Number(it.addedAt) || 0);
}
function mergeStates(base, incoming) {
  const out = emptyState();
  const a = (base && typeof base === 'object') ? base : emptyState();
  const b = (incoming && typeof incoming === 'object') ? incoming : emptyState();
  for (const field of ['books', 'bookmarks', 'vocab']) {
    const mapA = (a[field] && typeof a[field] === 'object') ? a[field] : {};
    const mapB = (b[field] && typeof b[field] === 'object') ? b[field] : {};
    for (const k of new Set([...Object.keys(mapA), ...Object.keys(mapB)])) {
      const va = mapA[k], vb = mapB[k];
      if (!va) out[field][k] = vb;
      else if (!vb) out[field][k] = va;
      else out[field][k] = itemTs(vb) >= itemTs(va) ? vb : va;
    }
  }
  out.updatedAt = Math.max(Number(a.updatedAt) || 0, Number(b.updatedAt) || 0, Date.now());
  return out;
}
async function handleState(req, res) {
  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, PUT, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store'
  };
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return; }
  if (req.method !== 'GET' && req.method !== 'PUT') { res.writeHead(405, cors); res.end(JSON.stringify({ error: 'Method not allowed' })); return; }
  const auth = req.headers.authorization || '';
  const m = auth.match(/^Bearer\s+(.+)$/i);
  const token = m ? m[1].trim() : '';
  if (token.length < 8 || token.length > 128) {
    res.writeHead(401, cors); res.end(JSON.stringify({ error: '同步口令无效（至少 8 位）' })); return;
  }
  const key = 'state:v1:' + createHash('sha256').update(token).digest('hex');
  const store = loadDevStates();
  const current = store[key] || emptyState();
  if (req.method === 'GET') {
    res.writeHead(200, cors); res.end(JSON.stringify(current)); return;
  }
  const raw = await readBody(req);
  if (raw.length > 2 * 1024 * 1024) {
    res.writeHead(413, cors); res.end(JSON.stringify({ error: '同步数据过大' })); return;
  }
  let incoming = null;
  try { incoming = JSON.parse(raw); } catch (e) {}
  if (!incoming || typeof incoming !== 'object') {
    res.writeHead(400, cors); res.end(JSON.stringify({ error: '无效 JSON' })); return;
  }
  const merged = mergeStates(current, incoming);
  store[key] = merged;
  saveDevStates(store);
  res.writeHead(200, cors); res.end(JSON.stringify(merged));
}

const srv = http.createServer(async (req, r) => {
  const p = decodeURIComponent(req.url.split('?')[0]);
  if (p === '/api/redeem') return handleRedeem(req, r);
  if (p === '/api/gutenberg') return handleGutenberg(req, r);
  if (p === '/api/state') return handleState(req, r);
  let fp = path.normalize(path.join(ROOT, p === '/' ? '/index.html' : p));
  if (!fp.startsWith(ROOT) || !fs.existsSync(fp) || fs.statSync(fp).isDirectory()) { r.writeHead(404); r.end('nf'); return; }
  const st = fs.statSync(fp);
  r.writeHead(200, {
    'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream',
    'Content-Length': st.size,
    'Last-Modified': st.mtime.toUTCString(),
    /* no-cache = 可以缓存但每次必须回源校验；杜绝启发式缓存吃旧文件 */
    'Cache-Control': 'no-cache, must-revalidate',
  });
  fs.createReadStream(fp).pipe(r);
});
/* 监听 '::' 在 Windows 上为双栈：Edge 把 localhost 解析成 ::1 也能连上 */
srv.listen(PORT, '::', () => console.log('serving (dual-stack, no-cache) on http://localhost:' + PORT));
