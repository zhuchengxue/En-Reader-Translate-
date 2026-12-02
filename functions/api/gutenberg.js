/* Cloudflare Pages Function: 古腾堡（Project Gutenberg）高可用代理。
 * 路由：GET /api/gutenberg?url=<encoded>  ->  透传目标（搜索 JSON / EPUB / TXT / 封面图）
 * 设计：
 *  - www.gutenberg.org 经常维护 503 或限流，且 Gutendex 默认返回 25MB 的带图 EPUB3；
 *  - 代理自动从 URL 提取书号，优先走官方高速镜像（pglaf / nabasny / aleph）拉取轻量无图 EPUB（约 300-600KB），
 *    依次兜底带图版与原 URL，保证书城下载与封面稳定秒开。
 *  - 仅放行受信任主机白名单，防止代理被滥用。
 */
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};
const ALLOW = [
  'gutendex.com',
  'www.gutenberg.org',
  'gutenberg.org',
  'gutenberg.pglaf.org',
  'aleph.pglaf.org',
  'gutenberg.nabasny.com',
  'gutenberg.reader.bible'
];
const MIRRORS = [
  'https://gutenberg.pglaf.org',
  'https://gutenberg.nabasny.com',
  'https://aleph.pglaf.org',
  'https://www.gutenberg.org'
];
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function buildCandidates(target) {
  const u = new URL(target);
  if (u.hostname === 'gutendex.com') return [target];

  const path = u.pathname;
  const idMatch = path.match(/\/(?:ebooks|cache\/epub)\/(\d+)/);
  if (!idMatch) return [target];
  const id = idMatch[1];

  const list = [];
  if (/\.epub/i.test(path)) {
    // 优先轻量无图 EPUB（通常 300-600KB，比 25MB 带图版快 40 倍），再兜底带图版与原链接
    for (const m of MIRRORS) list.push(`${m}/cache/epub/${id}/pg${id}.epub`);
    for (const m of MIRRORS.slice(0, 3)) list.push(`${m}/cache/epub/${id}/pg${id}-images-3.epub`);
    list.push(target);
  } else if (/\.txt/i.test(path)) {
    for (const m of MIRRORS) list.push(`${m}/cache/epub/${id}/pg${id}.txt`);
    list.push(target);
  } else if (/\.(?:jpe?g|png|webp)$/i.test(path) && path.startsWith('/cache/epub/')) {
    for (const m of MIRRORS) list.push(`${m}${path}`);
    list.push(target);
  } else {
    list.push(target);
  }
  return [...new Set(list)];
}

export async function onRequest(context) {
  const request = context.request;
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

  const target = new URL(request.url).searchParams.get('url');
  if (!target) return new Response('missing url', { status: 400, headers: cors });

  let host;
  try { host = new URL(target).hostname; } catch (e) { return new Response('bad url', { status: 400, headers: cors }); }
  if (!ALLOW.includes(host)) return new Response('host not allowed', { status: 403, headers: cors });

  const isSearch = host === 'gutendex.com';
  const candidates = isSearch ? [target, target] : buildCandidates(target);
  const timeoutMs = isSearch ? 18000 : 12000;
  let lastStatus = 502;
  for (const url of candidates) {
    try {
      const r = await fetch(url, {
        redirect: 'follow',
        headers: { 'User-Agent': UA },
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (r.ok && r.body) {
        const headers = {
          ...cors,
          'Content-Type': r.headers.get('content-type') || 'application/octet-stream',
          'Cache-Control': 'public, max-age=3600',
        };
        const len = r.headers.get('content-length');
        if (len) headers['Content-Length'] = len;
        return new Response(r.body, { status: 200, headers });
      }
      lastStatus = r.status || 502;
    } catch (e) {
      lastStatus = 502;
    }
  }
  return new Response('upstream ' + lastStatus, { status: lastStatus >= 400 ? lastStatus : 502, headers: cors });
}
