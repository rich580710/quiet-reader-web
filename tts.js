'use strict';
/* =====================================================================
   靜讀書房 — 有聲書（朗讀）第一階段
   - 以 Windows 內建語音（Web Speech API，離線）逐句朗讀書頁文字
   - 目前句子以淡黃色標示；整頁讀完自動翻頁；記住聽到哪一句
   - 語音來源集中在 VOICE 物件，之後可替換成自然語音引擎（如 sherpa-onnx）
   ===================================================================== */

Object.assign(ICONS, {
  headphones: 'M3 18v-6a9 9 0 0118 0v6M21 19a2 2 0 01-2 2h-1a2 2 0 01-2-2v-3a2 2 0 012-2h3zM3 19a2 2 0 002 2h1a2 2 0 002-2v-3a2 2 0 00-2-2H3z',
  play: 'M7 4.5l12 7.5-12 7.5z',
  pause: 'M8 5v14M16 5v14',
  skipBack: 'M18 19L8 12l10-7zM6 5v14',
  skipFwd: 'M6 5l10 7-10 7zM18 5v14'
});

const TTS = (() => {
  const synth = window.speechSynthesis;
  const CJK = /[㐀-鿿豈-﫿]/;
  const RATES = [0.75, 1, 1.25, 1.5, 1.75, 2];
  const st = {
    on: false, playing: false, page: 0, pd: null, sents: [], idx: 0, rects: [],
    token: 0, auto: false, rate: prefs.get('ttsRate', 1), lastScrollIdx: -1
  };

  /* ---------- 語音來源（之後可替換為自然語音引擎） ---------- */
  const VOICE = {
    list() { return synth ? synth.getVoices().filter(v => v.localService) : []; },
    pick(text) {
      const all = this.list(); if (!all.length) return null;
      const zh = CJK.test(text);
      const want = prefs.get(zh ? 'ttsVoiceZh' : 'ttsVoiceEn', '');
      const group = all.filter(v => zh ? /^zh/i.test(v.lang) : /^en/i.test(v.lang));
      // 使用者選過的語音優先；否則中文預設 Yating（台灣），英文預設美式語音
      return group.find(v => v.voiceURI === want)
        || (zh && group.find(v => /Yating/i.test(v.name)))
        || group.find(v => /TW|US/i.test(v.lang)) || group[0] || all[0];
    },
    speak(text, onend, onerror) {
      const u = new SpeechSynthesisUtterance(text);
      const v = this.pick(text);
      if (v) { u.voice = v; u.lang = v.lang; } else u.lang = CJK.test(text) ? 'zh-TW' : 'en-US';
      u.rate = st.rate;
      u.onend = onend;
      u.onerror = e => { if (e.error === 'interrupted' || e.error === 'canceled') return; onerror(e.error); };
      synth.speak(u);
    },
    stop() { if (synth) synth.cancel(); },
    label(v) { return v ? v.name.replace(/^Microsoft\s+/, '').split(/\s+-\s+/)[0] + (/^zh/i.test(v.lang) ? '・中文' : /^en/i.test(v.lang) ? '・英文' : '') : '無可用語音'; }
  };

  /* ---------- 取出書頁文字（沿用選字用的文字層） ---------- */
  async function pageText(n) {
    // 等翻頁動畫結束、該頁畫好（使用者自行翻頁時，新頁面可能還在繪製）
    for (let i = 0; i < 100 && (R.busy || !$(`#book > .page[data-page="${n}"] .textLayer`)); i++) await wait(50);
    const pageEl = $(`#book > .page[data-page="${n}"]`); if (!pageEl) return null;
    const tl = pageEl.querySelector('.textLayer');
    for (let i = 0; i < 60 && tl && !tl.querySelector('.endOfContent'); i++) await wait(50);
    if (!tl) return null;
    const spans = bodySpans(tl);
    let text = '', prevLine = null, prevPara = null; const segs = [];
    for (const { sp, line, para } of spans) {
      const t = sp.textContent; if (!t) continue;
      if (prevPara !== null && para !== prevPara) text += '\n'; // 換段：一定是句子的分界
      else if (prevLine !== null && line !== prevLine) { // 段內換行
        const a = text.slice(-1), b = t.trim()[0] || '';
        if (a === '-' && /[A-Za-z]/.test(text.slice(-2, -1)) && /[a-z]/.test(b)) text = text.slice(0, -1);
        else if (a && !/\s/.test(a) && !(CJK.test(a) || CJK.test(b))) text += ' ';
      }
      segs.push({ sp, start: text.length, end: text.length + t.length });
      text += t; prevLine = line; prevPara = para;
    }
    return { text, segs, sheet: pageEl.querySelector('.sheet') };
  }

  /* ---------- 版面分析：找出本文與閱讀順序 ----------
     一套固定流程，適用所有 PDF，不依賴特定書籍：
     1. 片段 → 行：垂直中心相近的片段是同一行（不管 PDF 寫入順序、不管字型）；
        同一行裡距離很遠的片段（欄距、表格）分成不同「行段」。
     2. 閱讀順序：對行段做 XY-cut（有欄間空白就先左欄後右欄，否則由上而下）。
     3. 行段 → 段落：依閱讀順序，緊接在下、左右重疊、字級相同的行段屬於同一段。
        字級只由「文字」量測；數字與標點常用另一套字型，不影響判斷，因此永遠跟著所在段落。
     4. 以「整段」決定要不要念，只略過有明確特徵的段落：
        沒有任何文字（頁碼、座標刻度）、字級和本文不同且不成段的短字（標題、圖表文字；
        字級不同但有整行寬度的段落仍是內文，照念）、
        圖表說明（圖／表＋編號開頭）、頁面最上／最下方的單行頁首頁尾。
        其餘一律朗讀：寧可多念，不漏念。 */
  const CAPTION = /^\s*(圖|表|附圖|附表|插圖|Figure|Fig\.?|Table|Chart|Exhibit)\s*[\dA-Z一二三四五六七八九十]+([\-–.．:：]\s*\d+)?/i;
  const LETTERS = /\p{L}/gu;
  const median = a => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
  function bodySpans(tl) {
    const all = [...tl.querySelectorAll('span')].filter(s => !s.classList.contains('markedContent') && s.firstChild && s.firstChild.nodeType === 3 && s.textContent.length);
    if (!all.some(s => s.textContent.trim())) return [];
    const tr = tl.getBoundingClientRect(), H = tr.height || 1;
    const items = [];
    for (const sp of all) {
      if (/rotate\(\s*-?[1-9]/.test(sp.style.transform || '')) continue; // 旋轉文字（座標軸標題等）不是橫排本文
      const r = sp.getBoundingClientRect(); if (!r.height) continue;
      const t = sp.textContent;
      items.push({ sp, t, ws: !t.trim(), x0: r.left - tr.left, x1: r.right - tr.left, y0: r.top - tr.top, y1: r.bottom - tr.top, h: r.height, n: (t.match(LETTERS) || []).length });
    }
    // 本文字級：以文字字數加權、最常見的字高
    const votes = new Map();
    for (const it of items) if (it.n) { const k = Math.round(it.h * 2) / 2; votes.set(k, (votes.get(k) || 0) + it.n); }
    let body = 0, best = -1; for (const [k, v] of votes) if (v > best) { best = v; body = k; }
    const unit = body || median(items.filter(i => !i.ws).map(i => i.h)) || 12;
    const sizeOf = list => { const a = []; for (const i of list) for (let k = 0; k < i.n; k++) a.push(i.h); return a.length ? median(a) : null; };

    // 1. 行：依垂直中心排序後分群
    const solid = items.filter(i => !i.ws).sort((a, b) => (a.y0 + a.y1) - (b.y0 + b.y1));
    const rows = [];
    for (const it of solid) {
      const c = (it.y0 + it.y1) / 2, r = rows[rows.length - 1];
      if (r && Math.abs(c - r.c) < 0.5 * Math.max(r.h, it.h)) { r.items.push(it); if (it.n) { r.cs.push(c); r.c = median(r.cs); r.h = Math.max(r.h, it.h); } }
      else rows.push({ c, cs: [c], h: it.h, items: [it] });
    }
    // 行內依左右排序；相距超過 1.5 個字高就分成不同行段
    const frs = [];
    for (const r of rows) {
      r.items.sort((a, b) => a.x0 - b.x0);
      let f = null;
      for (const it of r.items) {
        if (f && it.x0 - f.x1 <= 1.5 * Math.max(r.h, unit * 0.5)) { f.items.push(it); f.x1 = Math.max(f.x1, it.x1); f.y0 = Math.min(f.y0, it.y0); f.y1 = Math.max(f.y1, it.y1); }
        else { f = { items: [it], x0: it.x0, x1: it.x1, y0: it.y0, y1: it.y1 }; frs.push(f); }
      }
    }
    // 空白片段（英文單字間的空格）放回所在的行段
    for (const w of items) if (w.ws) {
      const c = (w.y0 + w.y1) / 2;
      const f = frs.find(f => c >= f.y0 && c <= f.y1 && w.x0 >= f.x0 - 1 && w.x0 <= f.x1 + 1);
      if (f) f.items.push(w);
    }
    for (const f of frs) { f.items.sort((a, b) => a.x0 - b.x0); f.n = f.items.reduce((s, i) => s + i.n, 0); f.size = sizeOf(f.items); }

    // 2. 閱讀順序：XY-cut
    const order = [];
    const cut = set => {
      if (set.length <= 1) { order.push(...set); return; }
      const gap = (arr, lo, hi) => { let g = 0, at = -1, end = arr[0][hi]; for (let i = 1; i < arr.length; i++) { const d = arr[i][lo] - end; if (d > g) { g = d; at = i; } end = Math.max(end, arr[i][hi]); } return [g, at]; };
      const byX = [...set].sort((a, b) => a.x0 - b.x0), byY = [...set].sort((a, b) => a.y0 - b.y0);
      const [vg, vi] = gap(byX, 'x0', 'x1'), [hg, hi] = gap(byY, 'y0', 'y1');
      if (vi > 0 && vg >= 1.5 * unit) { cut(byX.slice(0, vi)); cut(byX.slice(vi)); }      // 欄：先左後右
      else if (hi > 0) { cut(byY.slice(0, hi)); cut(byY.slice(hi)); }                     // 由上而下
      else order.push(...byY.sort((a, b) => (a.y0 - b.y0) || (a.x0 - b.x0)));
    };
    cut(frs);

    // 3. 段落：行距以本頁常見行距為準
    const lineGaps = [];
    for (let i = 1; i < order.length; i++) {
      const p = order[i - 1], f = order[i], g = f.y0 - p.y1, lh = Math.max(p.y1 - p.y0, f.y1 - f.y0);
      if (g > -0.5 * lh && g < 2 * lh && Math.min(p.x1, f.x1) > Math.max(p.x0, f.x0)) lineGaps.push(Math.max(0, g));
    }
    const lead = median(lineGaps);
    const paras = []; let cur = null;
    for (const f of order) {
      const p = cur && cur.frs[cur.frs.length - 1];
      let join = false;
      if (p) {
        const lh = Math.max(p.y1 - p.y0, f.y1 - f.y0), g = f.y0 - p.y1;
        const ps = sizeOf(cur.frs.flatMap(x => x.items));
        const same = !ps || !f.size || (f.size / ps > 0.87 && f.size / ps < 1.15);
        join = same && g > -0.5 * lh && g <= lead + 0.5 * lh && Math.min(p.x1, f.x1) > Math.max(p.x0, f.x0);
      }
      if (join) cur.frs.push(f); else { cur = { frs: [f] }; paras.push(cur); }
    }

    // 4. 以段落為單位決定是否朗讀
    // 本文欄寬：本文字級行段中較寬的那些（整行）的寬度
    const bodyW = (() => {
      const w = frs.filter(f => f.size && body && Math.abs(f.size / body - 1) < 0.15).map(f => f.x1 - f.x0).sort((a, b) => a - b);
      return w.length ? w[Math.floor(w.length * 0.9)] : Math.max(...frs.map(f => f.x1 - f.x0));
    })();
    for (const p of paras) {
      const its = p.frs.flatMap(f => f.items);
      p.text = p.frs.map(f => f.items.map(i => i.t).join('')).join(' ');
      p.size = sizeOf(its);
      const top = Math.min(...p.frs.map(f => f.y0)) / H, bot = Math.max(...p.frs.map(f => f.y1)) / H;
      // 成段文字：至少有一行寬度接近本文欄寬（字級不同的本文、註腳也照念；只略過短的標籤與標題）
      const prose = Math.max(...p.frs.map(f => f.x1 - f.x0)) >= 0.6 * bodyW;
      p.skip =
        !its.some(i => i.n) ? '無文字' :
        body && p.size && (p.size < body * 0.85 || p.size > body * 1.18) && !prose ? '字級不同的短字' :
        CAPTION.test(p.text) ? '圖表說明' :
        p.frs.length === 1 && (top < 0.08 || bot > 0.92) && !/[。！？.!?」』”]\s*$/.test(p.text) ? '頁首頁尾' : '';
    }
    st.lastLines = paras.map(p => ({ text: p.text, size: p.size && +p.size.toFixed(1), skip: p.skip, drop: !!p.skip, body }));
    const out = []; let line = 0;
    paras.forEach((p, pi) => { for (const f of p.frs) { line++; if (!p.skip) for (const i of f.items) out.push({ sp: i.sp, line, para: pi }); } });
    return out;
  }

  /* ---------- 切句 ---------- */
  function split(text) {
    const out = [], n = text.length, enders = '。！？；!?;…', closers = '」』）)"\'”’》】';
    const push = (a, b) => {
      while (a < b && /\s/.test(text[a])) a++;
      const t = text.slice(a, b).trim();
      if (!/[\p{L}\p{N}]/u.test(t) || /^[\(（]?\d{1,3}[.)）、．]$/.test(t)) return;   // 略過只有段落編號的「句子」
      const say = t.replace(/^[\(（]?\d{1,3}[.)）、．]\s*(?=[㐀-鿿A-Za-z])/, ''); // 朗讀時去掉句首段落編號（標示範圍不變）
      out.push({ start: a, end: b, text: say });
    };
    let s = 0;
    for (let i = 0; i < n; i++) {
      const c = text[i]; let cut = false;
      if (c === '\n') { push(s, i); s = i + 1; continue; } // 段落結束
      if (enders.includes(c)) cut = true;
      else if (c === '.' && (i + 1 >= n || /\s/.test(text[i + 1])) && !/(\b(Mr|Mrs|Ms|Dr|St|vs|etc|e\.g|i\.e)|\b[A-Z])$/.test(text.slice(Math.max(0, i - 4), i))) cut = true;
      if (cut) { let j = i + 1; while (j < n && (enders.includes(text[j]) || closers.includes(text[j]))) j++; push(s, j); s = j; i = j - 1; }
      else if (i - s >= 140 && '，,、：:'.includes(c)) { push(s, i + 1); s = i + 1; } // 過長的句子在逗號處分段
    }
    push(s, n);
    return out;
  }

  /* ---------- 標示目前句子 ---------- */
  function rectsFor(pd, s) {
    const sr = pd.sheet.getBoundingClientRect(), rs = [];
    for (const g of pd.segs) {
      if (g.end <= s.start || g.start >= s.end) continue;
      const tn = g.sp.firstChild, a = Math.max(0, s.start - g.start), b = Math.min(tn.length, s.end - g.start);
      if (b <= a) continue;
      const r = document.createRange(); r.setStart(tn, a); r.setEnd(tn, b);
      for (const c of r.getClientRects()) if (c.width > 1 && c.height > 1) rs.push([(c.left - sr.left) / sr.width, (c.top - sr.top) / sr.height, c.width / sr.width, c.height / sr.height]);
    }
    return mergeRects(rs);
  }
  function draw() {
    $$('#book .tts-layer').forEach(e => e.remove());
    if (!st.on || !st.rects.length) return;
    const sheet = $(`#book > .page[data-page="${st.page}"] .sheet`); if (!sheet) return;
    const layer = document.createElement('div'); layer.className = 'tts-layer';
    for (const [x, y, w, h] of st.rects) {
      const d = document.createElement('div'); d.className = 'tts-hl';
      d.style.left = (x * 100) + '%'; d.style.top = (y * 100) + '%'; d.style.width = (w * 100) + '%'; d.style.height = (h * 100) + '%';
      layer.append(d);
    }
    sheet.append(layer);
    if (st.lastScrollIdx !== st.idx + st.page * 1e4) { // 放大時讓目前句子保持在畫面內
      st.lastScrollIdx = st.idx + st.page * 1e4;
      const f = layer.firstChild.getBoundingClientRect(), sr = $('#stage').getBoundingClientRect();
      if (f.top < sr.top + 20 || f.bottom > sr.bottom - 20) layer.firstChild.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }

  /* ---------- 朗讀流程 ---------- */
  async function settle() { for (let i = 0; i < 80 && R.busy; i++) await wait(50); }
  async function startAt(page, idx = 0) {
    VOICE.stop();
    const tk = ++st.token;
    st.on = true; st.playing = true; showBar(true);
    if (!visibleNums().includes(page)) { st.auto = true; await go(page); await settle(); st.auto = false; }
    if (tk !== st.token) return;
    const pd = await pageText(page);
    if (tk !== st.token) return;
    st.page = page; st.pd = pd; st.sents = pd ? split(pd.text) : [];
    if (!st.sents.length) { // 這頁沒有文字（空白頁或掃描頁）→ 下一頁
      if (page >= R.N) return finish();
      return startAt(page + 1, 0);
    }
    st.idx = idx < 0 ? st.sents.length - 1 : clamp(idx, 0, st.sents.length - 1);
    speak(tk);
  }
  function speak(tk) {
    if (tk !== st.token || !st.playing) return;
    const s = st.sents[st.idx];
    if (!st.pd.sheet.isConnected) { startAt(st.page, st.idx); return; } // 頁面重新繪製過（例如縮放）
    st.rects = rectsFor(st.pd, s); draw(); save(); ui();
    R.lastActivity = Date.now();
    VOICE.speak(s.text, () => {
      if (tk !== st.token || !st.playing) return;
      if (st.idx + 1 < st.sents.length) { st.idx++; speak(tk); }
      else if (st.page < R.N) startAt(st.page + 1, 0);
      else finish();
    }, err => {
      console.warn('TTS error', err);
      if (tk !== st.token) return;
      st.playing = false; ui(); toast('朗讀時發生問題，請換一個語音試試', 3000);
    });
  }
  function finish() { st.playing = false; st.token++; VOICE.stop(); ui(); toast('已讀到最後一頁', 2000); }
  function save() { if (R.book) { R.book.tts = { page: st.page, idx: st.idx }; saveMeta(); } }

  /* ---------- 對外操作 ---------- */
  function play() {
    if (!synth) { toast('這台電腦無法使用語音朗讀'); return; }
    if (!VOICE.list().length) { toast('找不到可用的語音：請到 Windows 設定 → 時間與語言 → 語音，新增「中文（台灣）」語音', 6000); return; }
    hideSel();
    const vis = visibleNums().filter(Boolean);
    if (st.on && st.sents.length && vis.includes(st.page)) return startAt(st.page, st.idx);
    const saved = R.book && R.book.tts;
    if (saved && vis.includes(saved.page)) return startAt(saved.page, saved.idx);
    startAt(vis[0], 0);
  }
  function pause() { st.playing = false; st.token++; VOICE.stop(); ui(); }
  function toggle() {
    if (!R.open) return;
    if (st.playing) pause(); else play();
  }
  function step(d) {
    if (!st.on) return play();
    const i = st.idx + d;
    if (i >= 0 && i < st.sents.length) startAt(st.page, i);
    else if (d < 0 && st.page > 1) startAt(st.page - 1, -1);
    else if (d > 0 && st.page < R.N) startAt(st.page + 1, 0);
  }
  function stop() {
    st.on = false; st.playing = false; st.token++; VOICE.stop();
    st.rects = []; st.sents = []; st.pd = null; draw(); showBar(false); ui();
  }
  async function fromSelection(page, range) {
    const pd = await pageText(page); if (!pd) return;
    const seg = pd.segs.find(g => g.sp.contains(range.startContainer));
    const off = seg ? seg.start + (range.startContainer.nodeType === 3 ? range.startOffset : 0) : 0;
    const sents = split(pd.text);
    let k = sents.findIndex(s => off >= s.start && off < s.end);
    if (k < 0) k = Math.max(0, sents.findIndex(s => s.start >= off));
    startAt(page, k);
  }
  // 使用者自行翻頁：正在朗讀的頁面不在畫面上時，改從目前畫面開始
  function onPageChanged() {
    if (!st.on || st.auto) return;
    const vis = visibleNums().filter(Boolean);
    if (vis.includes(st.page)) return;
    if (st.playing) startAt(vis[0], 0);
    else { st.page = vis[0]; st.idx = 0; st.sents = []; st.rects = []; ui(); }
  }

  /* ---------- 播放列 ---------- */
  function showBar(on) {
    $('#ttsBar').hidden = !on;
    $('#reader').classList.toggle('tts-on', on);
    $('#ttsBtn').classList.toggle('on', on);
  }
  function ui() {
    if (!$('#ttsBar')) return;
    const pp = $('#ttsPlay'); setIcon(pp, st.playing ? 'pause' : 'play');
    pp.title = st.playing ? '暫停 (A)' : '播放 (A)';
    pp.classList.toggle('paused', !st.playing);
    const total = st.sents.length;
    $('#ttsPos').textContent = st.on && total ? `第 ${st.page} 頁・第 ${st.idx + 1}／${total} 句` : '準備朗讀';
    $('#ttsProg').style.width = (R.N ? ((st.page - 1 + (total ? (st.idx + 1) / total : 0)) / R.N * 100) : 0) + '%';
    $('#ttsRate').textContent = (st.rate % 1 ? st.rate.toFixed(2).replace(/0$/, '') : st.rate.toFixed(1)) + '×';
    const sample = st.sents[st.idx] ? st.sents[st.idx].text : (R.book ? R.book.title : '');
    $('#ttsVoice').textContent = VOICE.label(VOICE.pick(sample || '中'));
  }
  function rateMenu(btn) {
    openMenu(btn, RATES.map(r => ({ icon: r === st.rate ? 'check' : 'headphones', label: `${r}× ${r === 1 ? '（正常）' : ''}`, run: () => {
      st.rate = r; prefs.set('ttsRate', r); ui(); if (st.playing) startAt(st.page, st.idx);
    } })));
  }
  function voiceMenu(btn) {
    const vs = VOICE.list();
    if (!vs.length) { toast('找不到可用的語音'); return; }
    const cur = { zh: VOICE.pick('中'), en: VOICE.pick('a') };
    openMenu(btn, vs.map(v => {
      const zh = /^zh/i.test(v.lang);
      const on = (zh ? cur.zh : cur.en) === v;
      return { icon: on ? 'check' : 'headphones', label: `${VOICE.label(v)}（${v.lang}）`, run: () => {
        prefs.set(zh ? 'ttsVoiceZh' : 'ttsVoiceEn', v.voiceURI); ui(); if (st.playing) startAt(st.page, st.idx);
      } };
    }));
  }

  (function bind() {
    const bar = document.createElement('div'); bar.className = 'tts-bar'; bar.id = 'ttsBar'; bar.hidden = true;
    bar.innerHTML = `
      <button class="icon-btn" id="ttsPrev" title="上一句">${ic('skipBack')}</button>
      <button class="tts-play" id="ttsPlay" title="播放 (A)">${ic('play')}</button>
      <button class="icon-btn" id="ttsNext" title="下一句">${ic('skipFwd')}</button>
      <div class="tts-info"><span id="ttsPos">準備朗讀</span><div class="tts-prog"><i id="ttsProg"></i></div></div>
      <button class="tts-chip" id="ttsRate" title="朗讀速度">1.0×</button>
      <button class="tts-chip" id="ttsVoice" title="選擇語音">語音</button>
      <button class="icon-btn" id="ttsClose" title="結束朗讀">${ic('x')}</button>`;
    $('.rmain').append(bar);
    $('#ttsPlay').onclick = toggle;
    $('#ttsPrev').onclick = () => step(-1);
    $('#ttsNext').onclick = () => step(1);
    $('#ttsClose').onclick = stop;
    $('#ttsRate').onclick = e => rateMenu(e.currentTarget);
    $('#ttsVoice').onclick = e => voiceMenu(e.currentTarget);
    const btn = $('#ttsBtn'); btn.insertAdjacentHTML('afterbegin', ic('headphones'));
    btn.onclick = () => { if (!st.on) play(); else toggle(); };
    if (synth) synth.addEventListener?.('voiceschanged', ui);
    addEventListener('beforeunload', () => VOICE.stop());
    ui();
  })();

  return {
    toggle, play, pause, stop, step, fromSelection, onPageChanged, onView: draw,
    get active() { return st.on; }, get playing() { return st.playing; },
    async pageSentences(n) { const pd = await pageText(n); return pd ? split(pd.text).map(s => s.text) : []; }, // 檢查用：某頁會朗讀的句子
    get lastLines() { return st.lastLines; }
  };
})();
