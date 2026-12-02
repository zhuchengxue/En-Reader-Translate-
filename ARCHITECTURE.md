# 架构说明 (ARCHITECTURE)

纯前端、零构建英文原版书阅读器，部署于 Cloudflare Pages（静态资源 + `functions/api/` 同源函数）。

## 模块地图（按 `index.html` 加载顺序）

- `js/db.js`：IndexedDB（`books` 元数据 / `files` 二进制 / `vocab` 生词 / `bookmarks` 书签）与 `localStorage`（`Settings`、`Stats`）。
- `js/services.js`：`TTS`（Web Speech API）、`Dict`（dictionaryapi.dev）、`Translator`（多链路 `Promise.any` 竞速：自建代理 → 同源 `/api/translate` → Lingva → MyMemory）。
- `js/interaction.js`：基于坐标的命中取词（`caretRangeFromPoint` + `pointInRange`）、整句边界计算、临时高亮/还原（`flashWord` / `unwrapSpan`）、朗读句子切片（`buildSentenceSpans` / `cleanupTtsSpans`）。
- `js/readers/{txt,epub,pdf}.js`：三格式阅读引擎，按需加载 `vendor/` 下的 `epub.js` 与 `pdf.js`。
- `js/license.js`：休眠态的 Ed25519 买断制授权模块（`LICENSE_ENABLED = false`）。
- `js/gutenberg.js`：古腾堡书城客户端（走 `/api/gutenberg` 规避 CORS）。
- `js/sync.js`：轻量跨设备进度同步（仅同步 JSON 进度/书签/生词，基于内容指纹 SHA-256 匹配，支持 `#sync=` URL 免输口令绑定，走 `/api/state` + `SYNC_KV`）。
- `js/tts-controller.js`：连续朗读状态机，只依赖 Reader 统一契约。
- `js/popups.js`：词典卡片与句子翻译弹层的视口避让定位与增量渲染。
- `js/app.js`：视图路由、书架、导入、书城、书签、生词本、设置与事件绑定。

## Reader 统一契约

`TxtReader`、`EpubReader`、`PdfReader` 对上层暴露一致接口，`app.js` 与 `tts-controller.js` 不应使用 `instanceof` 穿透内部字段：

- 生命周期：`init(savedLocation)`、`destroy()`、`onResize()`
- 翻页与定位：`next()`、`prev()`、`goTo(target)`、`getLocation()`、`isLocationReady()`、`canAdvance()`、`advanceDelayMs`、`retryDelayMs`
- 目录与搜索：`getToc()`、`search(query)`、`showMatch(target, term)`
- 朗读与书签：`getBookmarkContext()`、`getPageText()`、`getCurrentText()`、`getPageSegments()`、`clearTts()`
- 排版设置：`setFontSize()`、`setLineHeight()`、`setMargin()`、`setPageMode()`、`setPageAnim()`、`setTheme()`

## 四条不可触碰的浏览器红线

1. **iOS Safari 坐标取词**：`.reader-container` 与 `.txt-content` 只能使用 `contain: style`（严禁 `contain: layout`），且不得设置 `touch-action: manipulation`；`caretRangeFromPoint` 失败时必须回退 `caretPositionFromPoint`。
2. **EPUB iframe 全屏选区**：全屏模式下严禁在 EPUB iframe 内建立原生 `Selection`（会触发 Chrome 退出原生全屏），必须走 `window.__FS_ACTIVE` + `flashWord(..., 'stay')` 临时高亮，关闭弹层时调用 `Interaction.clearSentence()`。
3. **PDF 文本层整词包裹**：`pdf.js` 会将单词拆为碎片 `<span>`，必须通过 `Interaction.wrapWords()` 包裹 `.w` 整词，且 `.textLayer .w` 保持 `position: static; display: inline`。
4. **Service Worker 缓存边界**：`sw.js` 采用网络优先策略，仅缓存同源静态资源且只缓存 `res.ok`，绝不缓存 `/api/*` 响应。
5. **`unwrapSpan` 严禁 `parent.normalize()`**：连续点击同段落第二个词时，`resolveHit` 先捕获新词的 `TextNode`/`Range`，随后 `onWordStart` 会还原上一个词的 span；若此时调用 `normalize()` 合并相邻文本节点，会把新词的 `TextNode` 从 DOM 分离并破坏 `Range`，导致 260ms 后的查词/句子翻译彻底失效。

## 发版流程

修改前端静态资源后运行：

```bash
npm run bump   # 一键递增并同步 index.html / js/app.js / sw.js / README.md 版本号
npm test       # 运行 Playwright 全量回归
```
