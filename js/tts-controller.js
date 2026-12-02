/* 连续朗读状态机：驱动浏览器内置 speechSynthesis，逐句/逐词跟随高亮并自动翻页。
 * 仅依赖 Reader 统一契约（getPageSegments / getPageText / canAdvance / next / clearTts / advanceDelayMs / retryDelayMs），
 * 不感知 TXT / EPUB / PDF 具体实现。 */
const TtsController = (() => {
  function setSegHighlight(seg, on) {
    if (!seg || !seg.nodes) return;
    for (const n of seg.nodes) {
      try { n.classList.toggle('tts-hl', on); } catch (e) {}
    }
  }

  function splitNodeIntoWords(n) {
    if (!n || !n.classList) return;
    if (n.classList.contains('w') || n.classList.contains('tts-word')) return;
    const text = n.textContent || '';
    if (!/\S/.test(text)) return;
    const toks = text.split(/(\s+)/);
    const doc = n.ownerDocument || document;
    const frag = doc.createDocumentFragment();
    for (const tk of toks) {
      if (tk === '') continue;
      if (/^\s+$/.test(tk)) {
        frag.appendChild(doc.createTextNode(tk));
      } else {
        const sp = doc.createElement('span');
        sp.className = 'tts-word';
        sp.textContent = tk;
        frag.appendChild(sp);
      }
    }
    while (n.firstChild) n.removeChild(n.firstChild);
    n.appendChild(frag);
  }

  function buildWordMap(seg) {
    if (seg._wordMap) return seg._wordMap;
    const nodes = seg.nodes || [];
    for (const n of nodes) splitNodeIntoWords(n);
    const spans = [];
    for (const n of nodes) {
      if (n && n.classList && n.classList.contains('w')) {
        spans.push(n);
      } else {
        try { n.querySelectorAll('.tts-word').forEach(sp => spans.push(sp)); } catch (e) {}
      }
    }
    const words = [];
    let off = 0;
    for (const sp of spans) {
      const t = (sp.textContent || '').trim();
      if (!t) continue;
      words.push({ text: t, node: sp, start: off, end: off + t.length });
      off += t.length + 1;
    }
    seg._wordMap = words;
    return words;
  }

  function wordAtCharIndex(words, ci) {
    if (!words || !words.length) return null;
    let pick = words[0];
    for (const w of words) {
      if (ci >= w.start) pick = w;
      else break;
    }
    return pick;
  }

  function create({ getReader, onToast, getButton }) {
    return {
      continuous: false,
      paused: false,
      rate: 0.95,
      _segIdx: null,
      _pageSegs: [],
      _pageKey: '',
      _lastKey: '',
      _nomove: 0,
      _empty: 0,
      _autoAdv: false,
      _curWord: null,

      toggle() {
        if (this.continuous && !this.paused) this.pause();
        else this.start();
      },

      start() {
        const reader = getReader();
        if (!reader) return;
        if (this.paused) { this._resume(); return; }
        if (this.continuous) { this.stop(); return; }
        this.continuous = true;
        this.paused = false;
        this._segIdx = null;
        this._lastKey = '';
        this._nomove = 0;
        this._empty = 0;
        this._pageSegs = [];
        this._updateBtn();
        this._step();
      },

      pause() {
        if (!this.continuous || this.paused) return;
        this.paused = true;
        try { TTS.stop(); } catch (e) {}
        this._clearCurrentWord();
        this._updateBtn();
      },

      _resume() {
        this.paused = false;
        this._updateBtn();
        if (this._segIdx == null || this._segIdx >= this._pageSegs.length) {
          this._segIdx = null;
          this._pageSegs = [];
          this._lastKey = '';
        }
        this._step();
      },

      stop() {
        this.continuous = false;
        this.paused = false;
        if (this._pageSegs) for (const s of this._pageSegs) setSegHighlight(s, false);
        this._clearCurrentWord();
        try { TTS.stop(); } catch (e) {}
        const reader = getReader();
        if (reader && reader.clearTts) { try { reader.clearTts(); } catch (e) {} }
        this._segIdx = null;
        this._pageSegs = [];
        this._updateBtn();
      },

      invalidatePage() {
        if (!this.continuous || this._autoAdv) return;
        this._segIdx = null;
        this._pageSegs = [];
        this._lastKey = '';
      },

      _clearCurrentWord() {
        if (this._curWord) {
          try { this._curWord.classList.remove('tts-cur'); } catch (e) {}
          this._curWord = null;
        }
      },

      async _step() {
        const reader = getReader();
        if (!this.continuous || this.paused || !reader) return;
        const retryMs = reader.retryDelayMs || 250;
        const advMs = reader.advanceDelayMs || 350;

        if (this._segIdx == null) {
          try { this._pageSegs = reader.getPageSegments ? reader.getPageSegments() : []; } catch (e) { this._pageSegs = []; }
          this._segIdx = 0;
          try { this._pageKey = (reader.getPageText ? (await reader.getPageText()) : '') || ''; } catch (e) { this._pageKey = ''; }
          if (!this._pageSegs.length) { this._emptyFail(reader, retryMs, advMs); return; }
          this._empty = 0;
        }

        if (this._segIdx >= this._pageSegs.length) {
          if (!this._canAdvance(reader)) { this.stop(); onToast('已读完'); return; }
          if (this._pageKey === this._lastKey) {
            if (++this._nomove > 8) { this.stop(); onToast('已读完'); return; }
            setTimeout(() => this._step(), retryMs);
            return;
          }
          this._nomove = 0;
          this._lastKey = this._pageKey;
          this._advance(reader);
          this._segIdx = null;
          setTimeout(() => this._step(), advMs);
          return;
        }

        const seg = this._pageSegs[this._segIdx];
        setSegHighlight(seg, true);
        const words = buildWordMap(seg);
        this._curWord = null;
        TTS.speak(seg.text, this.rate, {
          onBoundary: (ci) => {
            if (!this.continuous || this.paused) return;
            const w = wordAtCharIndex(words, ci);
            if (w && w.node !== this._curWord) {
              this._clearCurrentWord();
              try { w.node.classList.add('tts-cur'); } catch (e) {}
              this._curWord = w.node;
            }
          },
          onEnd: () => {
            if (!this.continuous || this.paused) return;
            this._clearCurrentWord();
            setSegHighlight(seg, false);
            this._segIdx++;
            this._step();
          }
        });
      },

      _emptyFail(reader, retryMs, advMs) {
        this._empty++;
        if (this._empty > 6 || !this._canAdvance(reader)) {
          this.stop();
          if (this._empty > 6) onToast('已读完');
          return;
        }
        this._segIdx = null;
        if (this._empty <= 2) {
          setTimeout(() => this._step(), retryMs);
        } else {
          this._advance(reader);
          setTimeout(() => this._step(), advMs);
        }
      },

      _canAdvance(reader) {
        return !!(reader && reader.canAdvance && reader.canAdvance());
      },

      _advance(reader) {
        this._autoAdv = true;
        try { reader && reader.next && reader.next(); } catch (e) {}
        this._autoAdv = false;
      },

      _updateBtn() {
        const b = getButton();
        if (!b) return;
        if (!this.continuous) { b.textContent = '朗读'; b.classList.remove('reading', 'paused'); }
        else if (this.paused) { b.textContent = '继续'; b.classList.add('paused'); b.classList.remove('reading'); }
        else { b.textContent = '停止'; b.classList.add('reading'); b.classList.remove('paused'); }
      }
    };
  }

  return { create };
})();
