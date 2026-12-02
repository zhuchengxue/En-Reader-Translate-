/* 轻量跨设备进度同步：仅同步 JSON 状态（进度 / 书签 / 生词），绝不上传书籍二进制文件。
 * 核心设计：
 *  - 用书籍二进制的 SHA-256 前 16 位（book.hash）跨设备匹配同一本书；
 *  - 手机端通过 URL #sync=<token> 一键免输入绑定，读取后立刻从地址栏抹除；
 *  - 服务端 PUT /api/state 负责确定性 LWW 合并，客户端单次往返即可完成推送+拉取。
 */
const Sync = (() => {
  const LS_TOKEN = 'en-reader-sync-token';
  const LS_LAST = 'en-reader-sync-last';
  const LS_TOMBS = 'en-reader-sync-tombstones';
  const LS_REMOTE = 'en-reader-remote-books';
  const MIN_TOKEN_LEN = 8;

  let pushTimer = null;
  let inFlight = null;
  let lastError = '';

  function getToken() { return (localStorage.getItem(LS_TOKEN) || '').trim(); }
  function setToken(token) {
    const t = String(token || '').trim();
    if (!t) {
      localStorage.removeItem(LS_TOKEN);
      localStorage.removeItem(LS_LAST);
      localStorage.removeItem(LS_REMOTE);
      lastError = '';
      return '';
    }
    if (t.length < MIN_TOKEN_LEN) throw new Error('口令至少 ' + MIN_TOKEN_LEN + ' 位');
    localStorage.setItem(LS_TOKEN, t);
    lastError = '';
    return t;
  }
  function isConfigured() { return getToken().length >= MIN_TOKEN_LEN; }
  function getLastSyncedAt() { return Number(localStorage.getItem(LS_LAST) || '0') || 0; }
  function getLastError() { return lastError; }

  /* 生成易读且高熵的同步口令（形如 ENR-A7K2-9MX4-Q5P8） */
  function generateToken() {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const bytes = new Uint8Array(12);
    if (window.crypto && crypto.getRandomValues) crypto.getRandomValues(bytes);
    else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    const chars = Array.from(bytes, b => alphabet[b % alphabet.length]);
    return 'ENR-' + chars.slice(0, 4).join('') + '-' + chars.slice(4, 8).join('') + '-' + chars.slice(8, 12).join('');
  }

  /* 从 URL #sync=<token> 自动绑定口令，并立即从地址栏抹除避免留在历史记录 */
  function checkHashToken() {
    try {
      const h = location.hash || '';
      const m = h.match(/^#sync=([^&]+)/);
      if (!m) return false;
      const token = decodeURIComponent(m[1]).trim();
      history.replaceState(null, '', location.pathname + location.search);
      if (token.length >= MIN_TOKEN_LEN) {
        setToken(token);
        return true;
      }
    } catch (e) {}
    return false;
  }

  function getShareUrl() {
    const t = getToken();
    if (!t) return '';
    return location.origin + location.pathname + '#sync=' + encodeURIComponent(t);
  }

  /* 软删除墓碑：保证在某台设备删除的书签/生词不会被旧设备复活 */
  function loadTombstones() {
    try {
      const d = JSON.parse(localStorage.getItem(LS_TOMBS) || '{}');
      return { bookmarks: d.bookmarks || {}, vocab: d.vocab || {} };
    } catch (e) { return { bookmarks: {}, vocab: {} }; }
  }
  function saveTombstones(t) {
    try { localStorage.setItem(LS_TOMBS, JSON.stringify(t)); } catch (e) {}
  }
  function recordBookmarkDelete(id) {
    if (!id) return;
    const t = loadTombstones();
    t.bookmarks[id] = Date.now();
    saveTombstones(t);
  }
  function recordVocabDelete(word) {
    if (!word) return;
    const t = loadTombstones();
    t.vocab[word] = Date.now();
    saveTombstones(t);
  }

  function getRemoteBooks() {
    try {
      const list = JSON.parse(localStorage.getItem(LS_REMOTE) || '[]');
      return Array.isArray(list) ? list : [];
    } catch (e) { return []; }
  }
  function saveRemoteBooks(list) {
    try { localStorage.setItem(LS_REMOTE, JSON.stringify(list || [])); } catch (e) {}
  }

  /* 为历史上已导入但尚无 hash 的旧书补算内容指纹 */
  async function ensureBookHashes() {
    const books = await DB.getAll('books');
    for (const b of books) {
      if (b.hash) continue;
      const f = await DB.get('files', b.id);
      if (f && f.data) {
        b.hash = await DB.computeHash(f.data);
        await DB.put('books', b);
      }
    }
    return books;
  }

  /* 组装本机轻量状态快照（仅 JSON，不含任何书文件二进制） */
  async function buildSnapshot() {
    const books = await ensureBookHashes();
    const idToHash = new Map();
    const bookMap = {};
    for (const b of books) {
      if (!b.hash) continue;
      idToHash.set(b.id, b.hash);
      bookMap[b.hash] = {
        hash: b.hash,
        title: b.title || '',
        author: b.author || '',
        type: b.type || 'txt',
        progress: Number(b.progress) || 0,
        location: b.location || null,
        updatedAt: Number(b.updatedAt || b.addedAt) || 0,
        gutenbergUrl: b.gutenbergUrl || ''
      };
    }

    const tombs = loadTombstones();
    const bmMap = {};
    const allBms = await DB.getAll('bookmarks');
    for (const bm of allBms) {
      const bh = bm.bookHash || idToHash.get(bm.bookId) || '';
      if (!bh) continue;
      bmMap[bm.id] = {
        id: bm.id,
        bookHash: bh,
        name: bm.name || '',
        label: bm.label || '',
        title: bm.title || '',
        text: bm.text || '',
        location: bm.location || null,
        addedAt: Number(bm.addedAt) || 0,
        deletedAt: 0
      };
    }
    for (const [id, delTs] of Object.entries(tombs.bookmarks)) {
      if (!bmMap[id] || delTs > bmMap[id].addedAt) {
        bmMap[id] = { id, deletedAt: delTs };
      }
    }

    const vocabMap = {};
    const allVocab = await DB.getAll('vocab');
    for (const v of allVocab) {
      vocabMap[v.word] = {
        word: v.word,
        phonetic: v.phonetic || '',
        zh: v.zh || '',
        en: v.en || '',
        book: v.book || '',
        addedAt: Number(v.addedAt) || 0,
        updatedAt: Number(v.updatedAt || v.addedAt) || 0,
        deletedAt: 0
      };
    }
    for (const [word, delTs] of Object.entries(tombs.vocab)) {
      if (!vocabMap[word] || delTs > vocabMap[word].updatedAt) {
        vocabMap[word] = { word, deletedAt: delTs };
      }
    }

    return {
      version: 1,
      updatedAt: Date.now(),
      books: bookMap,
      bookmarks: bmMap,
      vocab: vocabMap
    };
  }

  /* 将服务端合并后的状态写回本机 IndexedDB */
  async function applyMergedState(merged) {
    if (!merged || typeof merged !== 'object') return { updatedBooks: 0, remoteBooks: [] };
    const localBooks = await DB.getAll('books');
    const byHash = new Map();
    for (const b of localBooks) {
      if (b.hash) byHash.set(b.hash, b);
    }

    let updatedBooks = 0;
    const remoteOnly = [];
    for (const rb of Object.values(merged.books || {})) {
      if (!rb || !rb.hash) continue;
      const lb = byHash.get(rb.hash);
      if (lb) {
        const localTs = Number(lb.updatedAt || lb.addedAt) || 0;
        const remoteTs = Number(rb.updatedAt) || 0;
        if (remoteTs > localTs && (rb.location || rb.progress)) {
          lb.progress = Number(rb.progress) || 0;
          lb.location = rb.location || null;
          lb.updatedAt = remoteTs;
          if (!lb.gutenbergUrl && rb.gutenbergUrl) lb.gutenbergUrl = rb.gutenbergUrl;
          await DB.put('books', lb);
          updatedBooks++;
        }
      } else {
        remoteOnly.push({
          hash: rb.hash,
          title: rb.title || '未命名',
          author: rb.author || '',
          type: rb.type || 'txt',
          progress: Number(rb.progress) || 0,
          location: rb.location || null,
          updatedAt: Number(rb.updatedAt) || 0,
          gutenbergUrl: rb.gutenbergUrl || ''
        });
      }
    }
    remoteOnly.sort((a, b) => b.updatedAt - a.updatedAt);
    saveRemoteBooks(remoteOnly);

    /* 合并书签（仅写入本机已存在对应书籍的书签） */
    const tombs = loadTombstones();
    const localBms = await DB.getAll('bookmarks');
    const localBmById = new Map(localBms.map(b => [b.id, b]));
    for (const rbm of Object.values(merged.bookmarks || {})) {
      if (!rbm || !rbm.id) continue;
      if (rbm.deletedAt && rbm.deletedAt > (rbm.addedAt || 0)) {
        if (localBmById.has(rbm.id)) await DB.delBookmark(rbm.id);
        tombs.bookmarks[rbm.id] = rbm.deletedAt;
        continue;
      }
      const lb = rbm.bookHash ? byHash.get(rbm.bookHash) : null;
      if (!lb) continue;
      if (!localBmById.has(rbm.id)) {
        await DB.addBookmark({
          id: rbm.id,
          bookId: lb.id,
          bookHash: rbm.bookHash,
          name: rbm.name || '',
          label: rbm.label || '',
          title: rbm.title || '',
          text: rbm.text || '',
          location: rbm.location || null,
          addedAt: Number(rbm.addedAt) || Date.now()
        });
      }
    }

    /* 合并生词本 */
    const localVocab = await DB.getAll('vocab');
    const localVocabByWord = new Map(localVocab.map(v => [v.word, v]));
    for (const rv of Object.values(merged.vocab || {})) {
      if (!rv || !rv.word) continue;
      if (rv.deletedAt && rv.deletedAt > (rv.updatedAt || rv.addedAt || 0)) {
        if (localVocabByWord.has(rv.word)) await DB.del('vocab', rv.word);
        tombs.vocab[rv.word] = rv.deletedAt;
        continue;
      }
      const lv = localVocabByWord.get(rv.word);
      const localTs = lv ? Number(lv.updatedAt || lv.addedAt) || 0 : 0;
      const remoteTs = Number(rv.updatedAt || rv.addedAt) || 0;
      if (!lv || remoteTs > localTs) {
        await DB.put('vocab', {
          word: rv.word,
          phonetic: rv.phonetic || '',
          zh: rv.zh || '',
          en: rv.en || '',
          book: rv.book || '',
          addedAt: Number(rv.addedAt) || Date.now(),
          updatedAt: remoteTs || Date.now()
        });
      }
    }
    saveTombstones(tombs);
    return { updatedBooks, remoteBooks: remoteOnly };
  }

  /* 立即执行一次推送+拉取合并（并发去重） */
  async function syncNow(opts) {
    if (!isConfigured()) return { ok: false, skipped: true };
    if (inFlight) return inFlight;
    const o = opts || {};
    inFlight = (async () => {
      try {
        const snapshot = await buildSnapshot();
        const res = await fetch(location.origin + '/api/state', {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer ' + getToken()
          },
          body: JSON.stringify(snapshot),
          keepalive: !!o.keepalive,
          signal: o.keepalive ? undefined : AbortSignal.timeout(12000)
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          lastError = data.error || ('同步失败(' + res.status + ')');
          throw new Error(lastError);
        }
        const applied = await applyMergedState(data);
        const now = Date.now();
        localStorage.setItem(LS_LAST, String(now));
        lastError = '';
        return { ok: true, lastSyncedAt: now, ...applied };
      } catch (e) {
        lastError = (e && e.message) ? e.message : '同步失败';
        throw e;
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  }

  /* 防抖静默推送（翻页 / 书签 / 生词变更后调用） */
  function schedulePush(delayMs) {
    if (!isConfigured()) return;
    clearTimeout(pushTimer);
    pushTimer = setTimeout(() => {
      syncNow().catch(() => {});
    }, typeof delayMs === 'number' ? delayMs : 3000);
  }

  /* 页面切后台或关闭前用 keepalive 立刻保底推送一次 */
  function flushOnHide() {
    if (!isConfigured()) return;
    clearTimeout(pushTimer);
    syncNow({ keepalive: true }).catch(() => {});
  }

  return {
    MIN_TOKEN_LEN,
    getToken,
    setToken,
    isConfigured,
    getLastSyncedAt,
    getLastError,
    generateToken,
    checkHashToken,
    getShareUrl,
    getRemoteBooks,
    recordBookmarkDelete,
    recordVocabDelete,
    syncNow,
    schedulePush,
    flushOnHide
  };
})();
