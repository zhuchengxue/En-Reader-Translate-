/* 古腾堡书城：通过同源代理(/api/gutenberg)搜索与下载公版英文书，规避浏览器跨域限制。
 * 代理由 tools/serve.js(本地) 或 functions/api/gutenberg.js(生产 Cloudflare Pages) 提供。
 * 数据来自 Gutendex（Project Gutenberg 的开放目录 API）。 */
const Gutenberg = (() => {
  /* 仅允许这些受信任的公版书主机，避免代理被滥用来抓取任意外站 */
  const ALLOW = ['gutendex.com', 'www.gutenberg.org', 'gutenberg.org', 'gutenberg.pglaf.org', 'aleph.pglaf.org', 'gutenberg.nabasny.com', 'gutenberg.reader.bible'];

  function proxy(target) {
    return location.origin + '/api/gutenberg?url=' + encodeURIComponent(target);
  }
  function okHost(u) {
    try { return ALLOW.includes(new URL(u).hostname); } catch (e) { return false; }
  }

  /* Gutendex 偶发超时/维护时的内置热门公版经典兜底目录（封面与 EPUB 均经同源镜像代理下载） */
  const FALLBACK_BOOKS = [
    { id: 1342, title: 'Pride and Prejudice', author: 'Jane Austen' },
    { id: 11, title: "Alice's Adventures in Wonderland", author: 'Lewis Carroll' },
    { id: 1661, title: 'The Adventures of Sherlock Holmes', author: 'Arthur Conan Doyle' },
    { id: 64317, title: 'The Great Gatsby', author: 'F. Scott Fitzgerald' },
    { id: 84, title: 'Frankenstein; or, The Modern Prometheus', author: 'Mary Shelley' },
    { id: 174, title: 'The Picture of Dorian Gray', author: 'Oscar Wilde' },
    { id: 2701, title: 'Moby-Dick; or, The Whale', author: 'Herman Melville' },
    { id: 345, title: 'Dracula', author: 'Bram Stoker' },
    { id: 1260, title: 'Jane Eyre: An Autobiography', author: 'Charlotte Brontë' },
    { id: 98, title: 'A Tale of Two Cities', author: 'Charles Dickens' },
    { id: 1727, title: 'The Odyssey', author: 'Homer' },
    { id: 37106, title: 'Little Women', author: 'Louisa May Alcott' }
  ].map(x => ({
    gid: x.id,
    title: x.title,
    authors: [x.author],
    downloads: 100000,
    cover: proxy(`https://www.gutenberg.org/cache/epub/${x.id}/pg${x.id}.cover.medium.jpg`),
    formats: {
      'application/epub+zip': `https://www.gutenberg.org/ebooks/${x.id}.epub3.images`,
      'text/plain; charset=utf-8': `https://www.gutenberg.org/ebooks/${x.id}.txt.utf-8`
    }
  }));

  /* 搜索：term 为空时按下载量返回热门公版书；若 Gutendex 超时，首页热门自动回退内置经典书单 */
  async function search(term, page) {
    page = page || 1;
    const t = (term || '').trim();
    const q = t ? '?search=' + encodeURIComponent(t) : '?sort=download_count';
    const url = 'https://gutendex.com/books/' + q + '&page=' + page;
    try {
      const res = await fetch(proxy(url), { signal: AbortSignal.timeout(t ? 22000 : 12000) });
      if (!res.ok) throw new Error('搜索失败(' + res.status + ')');
      const data = await res.json();
      const results = (data.results || []).map(norm);
      return { results, next: !!data.next, count: data.count || 0 };
    } catch (e) {
      if (!t && page === 1) {
        return { results: FALLBACK_BOOKS, next: false, count: FALLBACK_BOOKS.length };
      }
      if (t && page === 1) {
        const ql = t.toLowerCase();
        const hits = FALLBACK_BOOKS.filter(b => b.title.toLowerCase().includes(ql) || b.authors.some(a => a.toLowerCase().includes(ql)));
        if (hits.length) return { results: hits, next: false, count: hits.length };
      }
      throw e;
    }
  }

  /* 把 Gutendex 原始条目规整成统一结构（封面也走同源代理，主站 503 时自动切镜像） */
  function norm(b) {
    const authors = (b.authors || []).map(a => fmtAuthor(a.name)).filter(Boolean);
    const rawCover = b.cover || (b.formats && b.formats['image/jpeg']) || '';
    const cover = rawCover && okHost(rawCover) ? proxy(rawCover) : rawCover;
    return {
      gid: b.id,
      title: Array.isArray(b.title) ? b.title.join(' / ') : (b.title || '未知书名'),
      authors,
      downloads: b.download_count || 0,
      cover,
      formats: b.formats || {}
    };
  }

  /* “姓, 名” → “名 姓”，更顺眼 */
  function fmtAuthor(name) {
    if (!name) return '';
    const parts = String(name).split(',').map(s => s.trim());
    if (parts.length === 2) return parts[1] + ' ' + parts[0];
    return name;
  }

  /* 优先 EPUB，其次纯文本；读者只支持这两种格式 */
  function bestFormat(formats) {
    const order = ['application/epub+zip', 'text/plain; charset=utf-8', 'text/plain; charset=us-ascii', 'text/plain'];
    for (const k of order) {
      if (formats[k]) return { url: formats[k], ext: k.indexOf('epub') >= 0 ? 'epub' : 'txt' };
    }
    return null;
  }

  /* 经由同源代理下载文件字节（gutenberg.org 不发 CORS 头，浏览器直连会被拦） */
  async function download(url) {
    if (!okHost(url)) throw new Error('不支持的来源');
    const res = await fetch(proxy(url), { signal: AbortSignal.timeout(60000) });
    if (!res.ok) throw new Error('下载失败(' + res.status + ')');
    return await res.arrayBuffer();
  }

  return { search, bestFormat, download, okHost };
})();
