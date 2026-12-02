/* 词典卡片与句子翻译弹层：负责视口避让定位、增量渲染、高亮 span 生命周期管理。 */
const PopupManager = (() => {
  function create({ getSettings, esc }) {
    const $ = s => document.querySelector(s);
    let dictCurrent = null;
    let currentSentence = '';
    let lastDictPos = null;
    let lastSentPos = null;
    let lastSentRect = null;

    /* 将弹层锚定在点击点附近且只定位一次，用 max-height 封顶避免异步内容到达时卡片跳动 */
    function placeNear(popup, x, y) {
      const topThreshold = 56, bottomThreshold = 64;
      const vw = window.innerWidth, vh = window.innerHeight;
      const w = popup.offsetWidth || (popup.classList.contains('dict-popup') ? 240 : 480);
      const spaceAbove = y - topThreshold;
      const spaceBelow = vh - bottomThreshold - y;
      const placeAbove = spaceAbove >= spaceBelow;
      const avail = (placeAbove ? spaceAbove : spaceBelow) - 12;

      if (placeAbove) {
        popup.style.top = 'auto';
        popup.style.bottom = (vh - (y - 12)) + 'px';
      } else {
        popup.style.bottom = 'auto';
        popup.style.top = (y + 24) + 'px';
      }

      if (popup.classList.contains('dict-popup')) {
        const body = popup.querySelector('.dict-body');
        if (body) body.style.maxHeight = Math.max(60, avail - 100) + 'px';
      } else {
        popup.style.maxHeight = Math.max(80, avail) + 'px';
        popup.style.overflowY = 'auto';
      }

      const left = Math.min(Math.max(8, x - w / 2), vw - w - 8);
      popup.style.left = left + 'px';
    }

    /* 句子弹层专用：放到选中整句之外，绝不遮挡高亮句子 */
    function placeNearSentence(popup, rect) {
      const topThreshold = 56, bottomThreshold = 64;
      const vw = window.innerWidth, vh = window.innerHeight;
      const w = popup.offsetWidth || 480;
      const spaceAbove = rect.top - topThreshold;
      const spaceBelow = vh - bottomThreshold - rect.bottom;
      const placeAbove = spaceAbove >= spaceBelow;
      const avail = (placeAbove ? spaceAbove : spaceBelow) - 12;

      if (placeAbove) {
        popup.style.top = 'auto';
        popup.style.bottom = (vh - (rect.top - 12)) + 'px';
      } else {
        popup.style.bottom = 'auto';
        popup.style.top = (rect.bottom + 12) + 'px';
      }

      popup.style.maxHeight = Math.max(80, avail) + 'px';
      popup.style.overflowY = 'auto';

      const cx = (rect.left + rect.right) / 2;
      const left = Math.min(Math.max(8, cx - w / 2), vw - w - 8);
      popup.style.left = left + 'px';
    }

    function hideDict() {
      $('#dict-popup').classList.add('hidden');
      if (dictCurrent && dictCurrent.span) {
        try { Interaction.unwrapSpan(dictCurrent.span); } catch (e) {}
      }
      dictCurrent = null;
      lastDictPos = null;
    }

    function hideSentence(clearHighlight) {
      const popup = $('#sent-popup');
      const wasOpen = popup.classList.contains('open');
      popup.classList.remove('open');
      lastSentPos = null;
      lastSentRect = null;
      if (clearHighlight) Interaction.clearSentence();
      return wasOpen;
    }

    async function showDict(word, x, y, range, doc, flashSpan) {
      const popup = $('#dict-popup');
      if (dictCurrent && dictCurrent.span) {
        try { Interaction.unwrapSpan(dictCurrent.span); } catch (e) {}
      }

      dictCurrent = { word, audio: '', zh: '', phonetic: '', en: '', meanings: [] };
      $('#dict-word').textContent = word;
      $('#dict-phonetic').textContent = '';
      $('#dict-body').innerHTML = '<div class="dict-loading">查询中…</div>';
      popup.classList.remove('hidden');
      lastDictPos = { x, y };
      placeNear(popup, x, y);

      let span = flashSpan;
      if (!span && range && doc) span = Interaction.flashWord(range, doc, 'stay');
      if (span) {
        try {
          span.classList.remove('w-sound-only');
          span.classList.add('w-stay');
          dictCurrent.span = span;
        } catch (e) {}
      }

      const render = () => {
        if (!dictCurrent || dictCurrent.word !== word) return;
        const lang = (getSettings().dictLang) || 'both';
        let html = '';
        if (lang !== 'en' && dictCurrent.zh && dictCurrent.zh !== word) {
          html += '<div class="dict-zh">' + esc(dictCurrent.zh) + '</div>';
        }
        if (lang !== 'zh') {
          for (const m of dictCurrent.meanings) {
            html += '<div class="dict-pos">[' + esc(m.pos) + ']</div><div class="dict-def">' + esc(m.def) + '</div>';
          }
        }
        if (!html) html = '<div class="dict-loading">未找到释义</div>';
        $('#dict-body').innerHTML = html;
        $('#dict-phonetic').textContent = dictCurrent.phonetic || '';
      };

      const proxy = getSettings().translateProxy;
      Translator.translate(word, proxy).then(zh => {
        if (dictCurrent && dictCurrent.word === word) { dictCurrent.zh = zh; render(); }
      }).catch(() => {});

      Dict.lookup(word).then(d => {
        if (dictCurrent && dictCurrent.word === word) {
          dictCurrent.audio = d.audio;
          dictCurrent.phonetic = d.phonetic;
          dictCurrent.en = (d.meanings[0] || {}).def || '';
          dictCurrent.meanings = d.meanings;
          render();
        }
      }).catch(() => {});
    }

    async function showSentence(sent, word, x, y, sentRect) {
      currentSentence = sent;
      const popup = $('#sent-popup');
      $('#sent-zh').textContent = '翻译中…';
      popup.classList.add('open');
      lastSentPos = { x, y };
      lastSentRect = sentRect || null;
      if (sentRect) placeNearSentence(popup, sentRect);
      else placeNear(popup, x, y);

      const proxy = getSettings().translateProxy;
      const [zhSent, zhWord] = await Promise.all([
        Translator.translate(sent, proxy),
        word ? Translator.translate(word, proxy) : Promise.resolve('')
      ]);
      if (currentSentence !== sent) return;

      let html = esc(zhSent);
      if (word && zhWord && zhWord !== word) {
        const cleaned = zhWord.replace(/\b(?:n|v|vt|vi|adj|adv|prep|conj|pron|det|art|num|int)\.\s*/gi, '');
        const cands = [...new Set([cleaned.trim(), ...cleaned.split(/[、,/，；;（）()]/).map(s => s.trim()).filter(s => s.length >= 1)])]
          .sort((a, b) => b.length - a.length);
        for (const c of cands) {
          if (c && zhSent.includes(c)) {
            html = esc(zhSent).split(esc(c)).join('<b class="kw">' + esc(c) + '</b>');
            break;
          }
        }
      }
      $('#sent-zh').innerHTML = html;
    }

    function repositionOnResize() {
      if (lastDictPos && !$('#dict-popup').classList.contains('hidden')) {
        placeNear($('#dict-popup'), lastDictPos.x, lastDictPos.y);
      }
      if ($('#sent-popup').classList.contains('open')) {
        if (lastSentRect) placeNearSentence($('#sent-popup'), lastSentRect);
        else if (lastSentPos) placeNear($('#sent-popup'), lastSentPos.x, lastSentPos.y);
      }
    }

    return {
      showDict,
      hideDict,
      showSentence,
      hideSentence,
      repositionOnResize,
      isDictOpen: () => !$('#dict-popup').classList.contains('hidden'),
      isSentOpen: () => $('#sent-popup').classList.contains('open'),
      getDictCurrent: () => dictCurrent,
      getCurrentSentence: () => currentSentence
    };
  }

  return { create };
})();
