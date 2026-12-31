'use strict';
/* =====================================================================
   靜讀書房 — 筆記本（Notion 風格的區塊編輯器）
   - 每本書一本筆記本，存在書籍資料 book.nb = { blocks, pages, cur, updatedAt }
     blocks 是最上層頁面；pages 是子頁面（頁面裡的「頁面」區塊 { t:'page', pid } 連到子頁面，可以一層套一層）
   - 區塊：文字、標題 1-3、項目／編號／待辦／摺疊清單、引言、標註框、分隔線、圖片
   - 「/」指令選單、Markdown 快捷輸入、Tab 縮排、拖曳排序、復原／重做
   - 書中連結（.bref）：點擊跳到書頁位置；書頁上也會顯示對應的筆記標記
   ===================================================================== */

const NB_TYPES = {
  p: '輸入文字，或輸入「/」選擇區塊類型', h1: '大標題', h2: '中標題', h3: '小標題',
  ul: '清單項目', ol: '清單項目', todo: '待辦事項', toggle: '摺疊清單標題', quote: '引言', callout: '輸入重點提示'
};
const NB_CMDS = [
  ['p', '文字', '一般段落', 'text paragraph wenzi', 'T'],
  ['h1', '大標題', '章節標題', 'h1 heading title', 'H1'],
  ['h2', '中標題', '段落標題', 'h2 heading', 'H2'],
  ['h3', '小標題', '小節標題', 'h3 heading', 'H3'],
  ['ul', '項目清單', '• 無序清單', 'bullet list ul', '•'],
  ['ol', '編號清單', '1. 有序清單', 'number list ol', '1.'],
  ['todo', '待辦清單', '可勾選的事項', 'todo check task', '☐'],
  ['toggle', '摺疊清單', '可展開／收合的內容', 'toggle collapse', '▸'],
  ['quote', '引言', '引用一段文字', 'quote', '❝'],
  ['callout', '標註框', '醒目的重點提示', 'callout note', '💡'],
  ['hr', '分隔線', '區隔不同段落', 'divider hr line', '—'],
  ['table', '表格', '可編輯的表格', 'table grid biaoge', '⊞'],
  ['pageref', '連結目前頁面', '插入可跳回書頁的連結', 'page link ref', 'link'],
  ['pick', '連結書中位置', '在書頁上點選精確位置', 'location pin pick', 'pin'],
  ['img', '圖片', '從電腦插入圖片', 'image picture', 'img'],
  ['page', '頁面', '新增子頁面，裡面可以再開頁面', 'page subpage yemian 頁面 子頁', 'single']
];
const NB_CONT = { ul: 'ul', ol: 'ol', todo: 'todo' };
// 書中連結（與書頁上的標記）可選的顏色
const NB_LCOLORS = { green: '綠', blue: '藍', purple: '紫', red: '紅', orange: '橘', yellow: '黃', gray: '灰' };
const nbLinkColor = () => { const c = prefs.get('nbLinkColor', 'green'); return NB_LCOLORS[c] ? c : 'green'; };
const nbid = () => 'b' + uid();

const nb = { book: null, blocks: [], hist: [], fut: [], burst: null, lastRange: null, lastBlock: null, refs: new Map(), slash: null, open: false, saved: 0,
  root: [], pages: {}, page: null }; // 子頁面：root = 最上層頁面的區塊；pages[id] = { id, title, blocks }；page = 目前開啟的頁面（null = 最上層）

/* ---------- sanitize & helpers ---------- */
const NB_OK = new Set(['B', 'STRONG', 'I', 'EM', 'U', 'S', 'STRIKE', 'CODE', 'MARK', 'BR', 'SPAN']);
function nbClean(html) {
  if (!html) return '';
  const t = document.createElement('template'); t.innerHTML = html;
  (function walk(node) {
    for (const ch of [...node.childNodes]) {
      if (ch.nodeType === 3) continue;
      if (ch.nodeType !== 1) { ch.remove(); continue; }
      const tag = ch.tagName;
      if (tag === 'A' && ch.classList.contains('bref')) {
        const keep = { p: ch.dataset.p, x: ch.dataset.x, y: ch.dataset.y, a: ch.dataset.a, c: NB_LCOLORS[ch.dataset.c] ? ch.dataset.c : null }, label = ch.textContent;
        for (const at of [...ch.attributes]) ch.removeAttribute(at.name);
        ch.className = 'bref' + (keep.x ? ' loc' : ''); ch.setAttribute('contenteditable', 'false');
        for (const [k, v] of Object.entries(keep)) if (v != null && /^[\w.\-]+$/.test(v)) ch.dataset[k] = v;
        ch.textContent = label; continue;
      }
      if (!NB_OK.has(tag)) {
        walk(ch);
        const frag = document.createDocumentFragment();
        if ((tag === 'DIV' || tag === 'P' || tag === 'LI') && ch.previousSibling) frag.append(document.createElement('br'));
        frag.append(...ch.childNodes); ch.replaceWith(frag); continue;
      }
      if (tag === 'SPAN') {
        const bg = ch.style.backgroundColor;
        for (const at of [...ch.attributes]) ch.removeAttribute(at.name);
        walk(ch);
        if (bg) ch.style.backgroundColor = bg; else ch.replaceWith(...ch.childNodes);
        continue;
      }
      for (const at of [...ch.attributes]) ch.removeAttribute(at.name);
      walk(ch);
    }
  })(t.content);
  const out = t.innerHTML;
  return out === '<br>' ? '' : out;
}
function nbText(html) { const t = document.createElement('template'); t.innerHTML = html || ''; return t.content.textContent; }
// 表格區塊的內容 = 所有儲存格合併（用於連結、字數等）
const nbBlockHtml = b => b.t === 'table' ? (b.rows || []).flat().join(' ') : (b.h || '');
const NB_COLW = 160;
// 依筆記本目前寬度平均分配欄寬，讓新表格剛好放得下
function nbFitCols(n, ind = 0) {
  const avail = ($('#nbBlocks')?.clientWidth || 600) - ind * 26 - 34;
  return Array(n).fill(Math.max(90, Math.min(NB_COLW + 60, Math.floor((avail - n - 4) / n))));
}
function nbNewTable(ind = 0, first = '') { return { id: nbid(), t: 'table', h: '', ind, head: true, rows: [[first, '', ''], ['', '', ''], ['', '', '']], cw: nbFitCols(3, ind) }; }
// 解析從 Excel／試算表複製的 Tab 分隔文字
function nbParseGrid(text) {
  const lines = text.replace(/\r/g, '').replace(/\n+$/, '').split('\n');
  if (lines.length < 1 || !lines.some(l => l.includes('\t'))) return null;
  const rows = lines.map(l => l.split('\t').map(v => { const d = document.createElement('div'); d.textContent = v; return d.innerHTML; }));
  const w = Math.max(...rows.map(r => r.length));
  rows.forEach(r => { while (r.length < w) r.push(''); });
  return rows;
}
const nbGet = id => nb.blocks.find(b => b.id === id);
const nbIdx = id => nb.blocks.findIndex(b => b.id === id);
const nbBlockEl = id => $(`#nbBlocks .nb-b[data-id="${id}"]`);
// 區塊群組：縮排比它深的連續區塊。
// 例外：b.out = 層級 L 表示「這一行是在清單收合時按 Tab 縮進去的」，不屬於層級 ≥ L 的摺疊清單
const nbEscapes = (x, lvl) => x.out != null && x.out <= lvl;
function nbGroupLen(i) { const b = nb.blocks[i]; let j = i + 1; while (j < nb.blocks.length && nb.blocks[j].ind > b.ind && !nbEscapes(nb.blocks[j], b.ind)) j++; return j - i; }
// 縮排到 newInd 時，會落進哪個「收合中的」摺疊清單：回傳該清單的層級（沒有則 null）
function nbCollapsedAbove(i, newInd) {
  let cur = newInd, lim = Infinity, esc = null;
  for (let k = i - 1; k >= 0 && cur > 0; k--) {
    const y = nb.blocks[k]; if (y.ind >= cur) continue;
    if (y.ind < lim && y.t === 'toggle' && y.col) esc = y.ind;
    if (y.out != null) lim = Math.min(lim, y.out);
    cur = y.ind;
  }
  return esc;
}
function nbHasContent(c) { return !!(c.textContent.length || c.querySelector('.bref,img')); }

// 游標位置（以文字長度計算，連結晶片視為不可分割）
function nbPointAt(el, off) {
  let res = null;
  (function walk(node) {
    for (const ch of node.childNodes) {
      if (res) return;
      if (ch.nodeType === 3) { if (off <= ch.length) { res = { node: ch, offset: off }; return; } off -= ch.length; }
      else if (ch.nodeType === 1) {
        if (ch.classList.contains('bref')) {
          const L = ch.textContent.length;
          if (off === 0) { res = { before: ch }; return; }
          if (off <= L) { res = { after: ch }; return; }
          off -= L;
        } else if (ch.tagName === 'BR') { if (off === 0) { res = { before: ch }; return; } }
        else walk(ch);
      }
    }
  })(el);
  return res;
}
function nbPlace(r, w, p, el) {
  if (!p) r['set' + w](el, el.childNodes.length);
  else if (p.before) r['set' + w + 'Before'](p.before);
  else if (p.after) r['set' + w + 'After'](p.after);
  else r['set' + w](p.node, p.offset);
}
function nbRange(el, a, b = a) { const r = document.createRange(); nbPlace(r, 'Start', nbPointAt(el, a), el); nbPlace(r, 'End', nbPointAt(el, b), el); return r; }
function nbSetCaret(el, off) { const s = getSelection(); s.removeAllRanges(); s.addRange(nbRange(el, off)); }
function nbCaret(el) {
  const s = getSelection(); if (!s.rangeCount) return 0;
  const r = s.getRangeAt(0); if (!el.contains(r.endContainer)) return 0;
  const pre = document.createRange(); pre.selectNodeContents(el); pre.setEnd(r.endContainer, r.endOffset);
  return pre.toString().length;
}
const nbAtStart = el => getSelection().isCollapsed && nbCaret(el) === 0;
const nbAtEnd = el => getSelection().isCollapsed && nbCaret(el) >= el.textContent.length;
function nbCaretRect() {
  const s = getSelection(); if (!s.rangeCount) return null;
  const r = s.getRangeAt(0).cloneRange(); r.collapse(true);
  const rc = r.getClientRects()[0];
  return rc && rc.height ? rc : null;
}
function nbLineEdge(el, dir) {
  const rc = nbCaretRect(); if (!rc) return true;
  const br = el.getBoundingClientRect(), lh = parseFloat(getComputedStyle(el).lineHeight) || 24;
  return dir < 0 ? rc.top - br.top < lh * .8 : br.bottom - rc.bottom < lh * .8;
}

/* ---------- 歷程（復原／重做） ---------- */
// 一般只記目前頁面；移動區塊到別頁時連同目標頁（pids，'' = 最上層）一起記，復原才會兩頁一致
const nbBlocksOfPid = p => p === '' ? nb.root : nb.pages[p]?.blocks;
function nbSnapshot(pids = []) {
  if (!pids.length) return JSON.stringify(nb.blocks);
  return JSON.stringify({ b: nb.blocks, x: Object.fromEntries(pids.filter(p => nbBlocksOfPid(p)).map(p => [p, nbBlocksOfPid(p)])) });
}
const nbSnapPids = s => s[0] === '{' ? Object.keys(JSON.parse(s).x || {}) : [];
function nbPushHist(pids) { const s = nbSnapshot(pids); if (nb.hist[nb.hist.length - 1] !== s) { nb.hist.push(s); if (nb.hist.length > 200) nb.hist.shift(); } nb.fut = []; }
function nbFocusedId() { const el = document.activeElement?.closest?.('#nbBlocks .nb-b'); return el ? el.dataset.id : null; }
function nbRestore(json) {
  const id = nbFocusedId(), v = JSON.parse(json);
  if (Array.isArray(v)) nb.blocks = v;
  else { nb.blocks = v.b; for (const [p, bl] of Object.entries(v.x || {})) { if (p === '') nb.root = bl; else if (nb.pages[p]) nb.pages[p].blocks = bl; } }
  nbRender(); nbSave();
  if (id && nbGet(id)) nbFocus(id, 'end');
}
function nbUndo() { nbSyncFocused(); if (!nb.hist.length) return; const s = nb.hist.pop(); nb.fut.push(nbSnapshot(nbSnapPids(s))); nbRestore(s); }
function nbRedo() { if (!nb.fut.length) return; const s = nb.fut.pop(); nb.hist.push(nbSnapshot(nbSnapPids(s))); nbRestore(s); }

/* ---------- 讀取／儲存 ---------- */
function nbBlocksOf(book) {
  if (book.nb && Array.isArray(book.nb.blocks)) return book.nb.blocks;
  const lines = (book.notebook || '').replace(/\s+$/, '').split('\n');
  if (lines.length === 1 && !lines[0]) return [];
  return lines.map(l => ({ id: nbid(), t: 'p', h: esc(l), ind: 0 }));
}
/* ---------- 子頁面 ---------- */
const nbpid = () => 'pg' + uid();
// 把目前頁面的區塊寫回所屬頁面
function nbStash() { if (nb.page && nb.pages[nb.page]) nb.pages[nb.page].blocks = nb.blocks; else if (!nb.page) nb.root = nb.blocks; }
const nbBlocksIn = pid => pid === nb.page ? nb.blocks : pid ? (nb.pages[pid]?.blocks || []) : nb.root;
// 從最上層沿著「頁面」區塊走訪所有還在使用中的頁面（被刪掉連結的頁面不算）
function nbWalk() {
  nbStash();
  const out = [], seen = new Set();
  (function visit(pid, path) {
    const blocks = pid ? nb.pages[pid]?.blocks : nb.root; if (!blocks) return;
    out.push({ pid, blocks, path });
    for (const b of blocks) if (b.t === 'page' && nb.pages[b.pid] && !seen.has(b.pid)) { seen.add(b.pid); visit(b.pid, [...path, b.pid]); }
  })(null, []);
  return out;
}
const nbPathOf = pid => (nbWalk().find(w => w.pid === pid) || { path: [] }).path;
const nbPageTitle = pid => (nb.pages[pid]?.title || '').trim() || '未命名頁面';
function nbNormBlocks(list) {
  return (list || []).map(b => ({ ...b, h: nbClean(b.h || ''), ind: b.ind || 0, ...(b.t === 'table' ? { rows: (b.rows && b.rows.length ? b.rows : [['']]).map(r => r.map(nbClean)) } : {}) }));
}
function nbNewPage(title = '') { const id = nbpid(); nb.pages[id] = { id, title, blocks: [{ id: nbid(), t: 'p', h: '', ind: 0 }] }; return id; }
// 複製頁面（連同裡面的子頁面）
function nbClonePage(pid) {
  nbStash();
  const src = nb.pages[pid]; if (!src) return nbNewPage();
  const id = nbpid();
  nb.pages[id] = { id, title: src.title, blocks: JSON.parse(JSON.stringify(src.blocks)).map(b => ({ ...b, id: nbid(), ...(b.t === 'page' ? { pid: nbClonePage(b.pid) } : {}) })) };
  return id;
}
// 把區塊（連同它底下縮排的子區塊）移到另一個頁面的最後面；pid = null 表示最上層
function nbMoveToPage(bid, pid) {
  pid = pid || null;
  const i = nbIdx(bid); if (i < 0 || pid === nb.page || (pid && !nb.pages[pid])) return;
  nbSyncFocused(); nbStash();
  const len = nbGroupLen(i), ids = nb.blocks.slice(i, i + len);
  if (pid && ids.some(g => g.t === 'page' && (g.pid === pid || nbPathOf(pid).includes(g.pid)))) return; // 不能把頁面移進自己裡面
  nbPushHist([pid || '']);
  const group = nb.blocks.splice(i, len), base = group[0].ind;
  group.forEach(g => { g.ind = Math.max(0, g.ind - base); });
  const dest = pid ? nb.pages[pid].blocks : nb.root;
  if (dest.length === 1 && dest[0].t === 'p' && !nbText(dest[0].h).trim() && !(dest[0].h || '').includes('bref')) dest.splice(0, 1); // 空白新頁面：直接取代那一行空白
  dest.push(...group);
  nbRender(); nbSave();
  toast(`已移到「${pid ? nbPageTitle(pid) : nb.book.title}」（Ctrl+Z 可復原）`, 2200);
}
// 區塊選單的「移到頁面…」：列出所有頁面（排除目前頁面與要移動的頁面本身）
function nbMovePicker(anchor, b) {
  const i = nbIdx(b.id), moving = nb.blocks.slice(i, i + nbGroupLen(i)).filter(g => g.t === 'page').map(g => g.pid);
  const items = [];
  for (const w of nbWalk()) {
    if (w.pid === nb.page || moving.some(m => w.path.includes(m))) continue;
    items.push({ icon: w.pid ? 'single' : 'notebook', label: '　'.repeat(w.path.length) + (w.pid ? nbPageTitle(w.pid) : nb.book.title + '（最上層）'), run: () => nbMoveToPage(b.id, w.pid) });
  }
  if (!items.length) { toast('還沒有其他頁面可以移過去。先用「/」→「頁面」建立頁面'); return; }
  openMenu(anchor, items);
}
function nbOpenPage(pid, focus) {
  nbSyncFocused(); nbStash(); nbSlashClose(); $('#nbFmt').hidden = true;
  nb.page = pid && nb.pages[pid] ? pid : null;
  nb.blocks = nb.page ? nb.pages[nb.page].blocks : nb.root;
  nb.hist = []; nb.fut = []; nb.lastRange = null; nb.lastBlock = null; nb.lastCell = null; nb.lastEl = null;
  nbRenderHead(); nbRender(); $('#nbScroll').scrollTop = 0;
  nbSave();
  if (focus === 'title') setTimeout(() => { const t = $('#nbTitle'); t.focus(); nbSetCaret(t, t.textContent.length); }, 30);
}
// 標題與路徑（麵包屑）
function nbRenderHead() {
  const t = $('#nbTitle'), cr = $('#nbCrumbs'); if (!t || !nb.book) return;
  if (!nb.page) {
    t.textContent = nb.book.title; t.contentEditable = 'false'; t.classList.remove('editable');
    cr.hidden = true; cr.replaceChildren();
  } else {
    t.textContent = nb.pages[nb.page].title || ''; t.contentEditable = 'true'; t.classList.add('editable');
    const path = nbPathOf(nb.page);
    cr.innerHTML = `<button data-pg="">${ic('notebook')}<span>${esc(nb.book.title)}</span></button>` +
      path.map((p, i) => `<span class="sep">›</span>` + (i === path.length - 1 ? `<span class="cur">${esc(nbPageTitle(p))}</span>` : `<button data-pg="${p}"><span>${esc(nbPageTitle(p))}</span></button>`)).join('');
    cr.hidden = false;
  }
}

function nbSave() {
  if (!nb.book) return;
  nbStash();
  const anc = nb.book.nb?.anc; // 同步用：這份筆記本已經包含了哪些版本
  nb.book.nb = { blocks: nb.root, pages: nb.pages, cur: nb.page, updatedAt: Date.now(), ...(anc ? { anc } : {}) };
  delete nb.book.notebook;
  nb.saved = Date.now();
  saveMeta(); nbRefsSoon(); nbMetaSoon();
}
// 把可編輯元素（段落 .nb-c 或儲存格 .nb-cell）的內容寫回資料
function nbSyncEl(el) {
  if (!el) return null;
  const b = nbGet(el.closest('.nb-b')?.dataset.id); if (!b) return null;
  if (el.classList.contains('nb-cell')) { const r = +el.dataset.r, c = +el.dataset.c; if (b.rows?.[r]) b.rows[r][c] = nbClean(el.innerHTML); }
  else b.h = nbClean(el.innerHTML);
  return b;
}
function nbSyncFocused() { nbSyncEl(document.activeElement?.closest?.('#nbBlocks .nb-c, #nbBlocks .nb-cell')); }

/* ---------- 書中連結 ---------- */
function nbChip(ref, label) {
  const a = document.createElement('a');
  a.className = 'bref' + (ref.x != null ? ' loc' : ''); a.contentEditable = 'false';
  a.dataset.p = ref.p;
  if (ref.x != null) { a.dataset.x = (+ref.x).toFixed(4); a.dataset.y = (+ref.y).toFixed(4); }
  if (ref.a) a.dataset.a = ref.a;
  const c = ref.c || nbLinkColor(); if (c !== 'green') a.dataset.c = c; // 綠色是預設，不另外記
  a.textContent = label || `第 ${ref.p} 頁`;
  return a;
}
// 所有頁面（含子頁面）裡的書中連結，依書頁分組；pg = 連結所在的頁面
function nbComputeRefs() {
  const map = new Map();
  for (const { pid, blocks } of nbWalk()) for (const b of blocks) {
    const html = nbBlockHtml(b);
    if (!html.includes('bref')) continue;
    const t = document.createElement('template'); t.innerHTML = html;
    t.content.querySelectorAll('a.bref').forEach(a => {
      const p = +a.dataset.p; if (!p) return;
      if (!map.has(p)) map.set(p, []);
      map.get(p).push({ p, x: a.dataset.x != null ? +a.dataset.x : null, y: a.dataset.y != null ? +a.dataset.y : null, c: a.dataset.c || null, bid: b.id, pg: pid, text: nbText(html).slice(0, 80) });
    });
  }
  return map;
}
const nbRefsSoon = debounce(() => {
  const old = nb.refs; nb.refs = nbComputeRefs();
  const sig = m => p => JSON.stringify((m.get(p) || []).map(r => [r.x, r.y, r.bid, r.c]));
  const pages = new Set([...old.keys(), ...nb.refs.keys()]);
  if (!R.open) return;
  visibleNums().filter(Boolean).forEach(p => { if (pages.has(p) && sig(old)(p) !== sig(nb.refs)(p)) refreshPage(p); });
}, 300);
const nbMetaSoon = debounce(nbRenderMeta, 400);
function nbRenderMeta() {
  if (!nb.book) return;
  const n = nb.blocks.filter(b => b.t === 'hr' || b.t === 'img' || b.t === 'table' || b.t === 'page' || nbText(b.h).trim()).length;
  const refs = [...nb.refs.values()].reduce((s, l) => s + l.filter(r => r.pg === nb.page).length, 0);
  const subs = nb.blocks.filter(b => b.t === 'page').length;
  const upd = nb.book.nb?.updatedAt;
  $('#nbMeta').textContent = `${n} 個區塊${subs ? ` · ${subs} 個子頁面` : ''} · ${refs} 個書中連結${upd ? ' · 最後編輯 ' + relTime(upd) : ''}`;
  $('#nbSaved').textContent = nb.saved ? '已自動儲存' : '';
}

function nbInsertRef(ref, label) {
  nbPushHist();
  let c = null;
  const r = nb.lastRange;
  if (r && nb.lastEl && document.body.contains(nb.lastEl)) c = nb.lastEl;
  if (!c || !c.contains(r.startContainer)) {
    const last = nb.blocks[nb.blocks.length - 1];
    let target = last && last.t === 'p' && !nbText(last.h).trim() && !(last.h || '').includes('bref') ? last : null;
    if (!target) { target = { id: nbid(), t: 'p', h: '', ind: 0 }; nb.blocks.push(target); nbRender(); }
    c = nbBlockEl(target.id).querySelector('.nb-c');
    c.focus(); nbSetCaret(c, c.textContent.length);
  } else {
    c.focus(); const s = getSelection(); s.removeAllRanges(); s.addRange(r);
  }
  const s = getSelection(), rg = s.getRangeAt(0);
  rg.deleteContents();
  const chip = nbChip(ref, label), sp = document.createTextNode(' ');
  rg.insertNode(sp); rg.insertNode(chip);
  const after = document.createRange(); after.setStartAfter(sp); after.collapse(true); s.removeAllRanges(); s.addRange(after);
  nbSyncEl(c);
  nbRememberRange(); nbSave();
}
function nbCurrentRef() { const p = visibleNums().filter(Boolean)[0]; return { p }; }

/* ---------- 修改書中連結：顏色、改連結位置、取消連結 ---------- */
const nbChipHost = a => a.closest('#nbBlocks .nb-c, #nbBlocks .nb-cell');
// 直接修改畫面上的連結元素，再寫回資料（可用 Ctrl+Z 復原）
function nbChipEdit(chips, fn) {
  const hosts = new Set(chips.map(nbChipHost).filter(Boolean)); if (!hosts.size) return;
  nbSyncFocused(); nbPushHist();
  chips.forEach(fn);
  hosts.forEach(h => nbSyncEl(h)); nbSave();
}
const nbUnlink = chips => nbChipEdit(chips, a => a.replaceWith(document.createTextNode(a.textContent)));
const nbRecolor = (chips, c) => nbChipEdit(chips, a => { if (c === 'green') delete a.dataset.c; else a.dataset.c = c; });
function nbRetarget(chip, ref) {
  nbChipEdit([chip], a => {
    const auto = /^第 \d+ 頁$/.test(a.textContent); // 沒有自訂文字的連結，文字跟著頁碼改
    a.dataset.p = ref.p; delete a.dataset.a;
    if (ref.x != null) { a.dataset.x = (+ref.x).toFixed(4); a.dataset.y = (+ref.y).toFixed(4); a.classList.add('loc'); }
    else { delete a.dataset.x; delete a.dataset.y; a.classList.remove('loc'); }
    if (auto) a.textContent = `第 ${ref.p} 頁`;
  });
}
function nbRepick(chip) {
  const host = nbChipHost(chip), bid = chip.closest('.nb-b').dataset.id, pg = nb.page;
  const cell = host.classList.contains('nb-cell') ? `.nb-cell[data-r="${host.dataset.r}"][data-c="${host.dataset.c}"]` : '.nb-c';
  const idx = [...host.querySelectorAll('.bref')].indexOf(chip);
  nbShowPage(true);
  startPick(loc => {
    const a = nb.page === pg && nbBlockEl(bid)?.querySelector(cell)?.querySelectorAll('.bref')[idx];
    if (!a) return;
    nbRetarget(a, loc); toast(`已改連到第 ${loc.p} 頁的位置`, 1600);
  });
}
const nbColorRow = (cur, run) => ({ label: '顏色', row: Object.entries(NB_LCOLORS).map(([k, n]) => ({ color: `var(--lc-${k})`, label: n + '色', on: k === cur, run: () => run(k) })) });
function nbChipMenu(chip) {
  openMenu(chip, [
    { icon: 'book', label: `前往第 ${chip.dataset.p} 頁`, run: () => chip.click() },
    nbColorRow(chip.dataset.c || 'green', c => nbRecolor([chip], c)),
    { sep: true },
    { icon: 'link', label: '改連到目前頁面', run: () => nbRetarget(chip, nbCurrentRef()) },
    { icon: 'pin', label: '重新指定書中位置…', run: () => nbRepick(chip) },
    { icon: 'text', label: '取消連結（保留文字）', run: () => nbUnlink([chip]) },
    { icon: 'trash', label: '刪除連結', red: true, run: () => nbChipEdit([chip], a => a.remove()) }
  ]);
}

/* ---------- 繪製 ---------- */
function nbOlLabel(n, ind) {
  const d = ind % 3;
  if (d === 1) { let s = ''; n--; do { s = String.fromCharCode(97 + n % 26) + s; n = Math.floor(n / 26) - 1; } while (n >= 0); return s; }
  if (d === 2) { const r = [['m', 1000], ['cm', 900], ['d', 500], ['cd', 400], ['c', 100], ['xc', 90], ['l', 50], ['xl', 40], ['x', 10], ['ix', 9], ['v', 5], ['iv', 4], ['i', 1]]; let s = ''; for (const [k, v] of r) while (n >= v) { s += k; n -= v; } return s; }
  return String(n);
}
function nbEl(b, num) {
  const el = document.createElement('div');
  el.className = `nb-b t-${b.t}${b.ck ? ' ck' : ''}${b.col ? ' col' : ''}`;
  el.dataset.id = b.id; el.style.setProperty('--ind', b.ind || 0);
  el.innerHTML = `<div class="nb-g" contenteditable="false"><button class="nb-add" title="在下方新增區塊" tabindex="-1">${ic('plus')}</button><button class="nb-drag" title="拖曳移動，點一下開啟選單" tabindex="-1">${ic('grip', 'style="stroke-width:3"')}</button></div>`;
  if (b.t === 'hr') { el.insertAdjacentHTML('beforeend', '<div class="nb-hr" tabindex="0"><hr></div>'); return el; }
  if (b.t === 'img') {
    const w = document.createElement('div'); w.className = 'nb-imgw'; w.tabIndex = 0;
    const img = document.createElement('img'); img.src = b.src || ''; img.alt = ''; w.append(img); el.append(w); return el;
  }
  if (b.t === 'table') { el.append(nbTableEl(b)); return el; }
  if (b.t === 'page') {
    const kids = (nb.pages[b.pid]?.blocks || []).filter(x => x.t === 'page').length;
    el.insertAdjacentHTML('beforeend', `<div class="nb-page" tabindex="0" title="開啟頁面（Enter）">${ic('single')}<span class="nb-page-t"></span>${kids ? `<span class="nb-page-n">${kids} 個子頁面</span>` : ''}</div>`);
    const t = el.querySelector('.nb-page-t'); t.textContent = nbPageTitle(b.pid); t.classList.toggle('untitled', !(nb.pages[b.pid]?.title || '').trim());
    return el;
  }
  let pre = '';
  if (b.t === 'ul') pre = `<span class="nb-pre"><i class="dot d${(b.ind || 0) % 3}"></i></span>`;
  else if (b.t === 'ol') pre = `<span class="nb-pre num">${nbOlLabel(num, b.ind || 0)}.</span>`;
  else if (b.t === 'todo') pre = `<span class="nb-pre"><button class="nb-ck" title="勾選" tabindex="-1">${b.ck ? ic('check') : ''}</button></span>`;
  else if (b.t === 'toggle') pre = `<span class="nb-pre"><button class="nb-tg" title="展開／收合" tabindex="-1">${ic('chevR')}</button></span>`;
  else if (b.t === 'callout') pre = `<span class="nb-pre">💡</span>`;
  el.insertAdjacentHTML('beforeend', pre + `<div class="nb-c" contenteditable="true" spellcheck="false" data-ph="${NB_TYPES[b.t] || ''}"></div>`);
  el.querySelector('.nb-c').innerHTML = b.h || '';
  return el;
}
function nbRender() {
  const host = $('#nbBlocks'); if (!host) return;
  if (!nb.blocks.length) nb.blocks.push({ id: nbid(), t: 'p', h: '', ind: 0 });
  const frag = document.createDocumentFragment();
  let hideBelow = Infinity; const nums = [];
  for (const b of nb.blocks) {
    b.ind = b.ind || 0;
    nums.length = b.ind + 1;
    for (let k = 0; k <= b.ind; k++) if (nums[k] == null) nums[k] = 0;
    if (b.t === 'ol') nums[b.ind]++; else nums[b.ind] = 0;
    if (b.ind > hideBelow && !nbEscapes(b, hideBelow)) continue;
    hideBelow = Infinity;
    if (b.t === 'toggle' && b.col) hideBelow = b.ind;
    frag.append(nbEl(b, nums[b.ind]));
  }
  host.replaceChildren(frag);
  host.querySelectorAll('.bref').forEach(a => { a.title = '點一下跳到書頁；按右鍵可改顏色、改連結位置或取消連結'; });
  host.classList.toggle('only', nb.blocks.length === 1 && nb.blocks[0].t === 'p' && !nb.blocks[0].h);
  nbRenderMeta();
}
/* ---------- 表格 ---------- */
function nbTableEl(b) {
  const w = document.createElement('div'); w.className = 'nb-tblw'; w.contentEditable = 'false';
  const sc = document.createElement('div'); sc.className = 'nb-tbl-scroll';
  const t = document.createElement('table'); t.className = 'nb-tbl' + (b.head ? ' head' : '');
  const C = b.rows[0]?.length || 1;
  b.cw = b.cw || []; while (b.cw.length < C) b.cw.push(NB_COLW);
  t.innerHTML = `<colgroup>${b.cw.slice(0, C).map(px => `<col style="width:${px}px">`).join('')}</colgroup>`;
  t.style.width = nbTblWidth(b.cw.slice(0, C)) + 'px';
  const tb = document.createElement('tbody');
  b.rows.forEach((row, r) => {
    const tr = document.createElement('tr');
    row.forEach((html, c) => {
      const td = document.createElement('td');
      const cell = document.createElement('div'); cell.className = 'nb-cell'; cell.contentEditable = 'true'; cell.spellcheck = false;
      cell.dataset.r = r; cell.dataset.c = c; cell.innerHTML = html || '';
      td.append(cell);
      if (r === 0) { const rs = document.createElement('span'); rs.className = 'nb-colrs'; rs.dataset.c = c; rs.title = '拖曳調整欄寬'; td.append(rs); }
      tr.append(td);
    });
    tb.append(tr);
  });
  t.append(tb); sc.append(t); w.append(sc);
  w.insertAdjacentHTML('beforeend', `<button class="nb-tadd-c" title="新增一欄" tabindex="-1">${ic('plus')}</button><button class="nb-tadd-r" title="新增一列" tabindex="-1">${ic('plus')}</button>`);
  return w;
}
// 新表格：依實際容器寬度平均分配欄寬，剛好放得下、不出現捲軸
function nbFitTable(b) {
  const sc = $(`#nbBlocks .nb-b[data-id="${b.id}"] .nb-tbl-scroll`); if (!sc) return;
  const C = b.rows[0].length, w = Math.max(90, Math.min(NB_COLW + 60, Math.floor((sc.clientWidth - 14) / C)));
  b.cw = Array(C).fill(w);
  sc.querySelectorAll('col').forEach(col => { col.style.width = w + 'px'; });
  sc.querySelector('table').style.width = nbTblWidth(b.cw) + 'px';
}
// 表格總寬＝各欄寬＋框線（明確指定，避免框線讓實際寬度比容器多出幾 px 而出現捲軸）
const nbTblWidth = cw => cw.reduce((s, v) => s + v, 0) + 1;
function nbCellFocus(bid, r, c, pos = 'end') {
  const cell = $(`#nbBlocks .nb-b[data-id="${bid}"] .nb-cell[data-r="${r}"][data-c="${c}"]`); if (!cell) return;
  cell.focus(); nbSetCaret(cell, pos === 'end' ? cell.textContent.length : pos === 'start' ? 0 : pos);
}
function nbTblOp(b, op, r, c) {
  nbSyncFocused(); nbPushHist();
  const R = b.rows.length, C = b.rows[0].length, empty = () => Array(C).fill('');
  let fr = r, fc = c;
  switch (op) {
    case 'rowAbove': b.rows.splice(r, 0, empty()); break;
    case 'rowBelow': b.rows.splice(r + 1, 0, empty()); fr = r + 1; break;
    case 'colLeft': b.rows.forEach(row => row.splice(c, 0, '')); b.cw.splice(c, 0, NB_COLW); break;
    case 'colRight': b.rows.forEach(row => row.splice(c + 1, 0, '')); b.cw.splice(c + 1, 0, NB_COLW); fc = c + 1; break;
    case 'delRow': if (R > 1) { b.rows.splice(r, 1); fr = Math.min(r, R - 2); } else return nbDelBlock(b); break;
    case 'delCol': if (C > 1) { b.rows.forEach(row => row.splice(c, 1)); b.cw.splice(c, 1); fc = Math.min(c, C - 2); } else return nbDelBlock(b); break;
    case 'head': b.head = !b.head; break;
  }
  nbRender(); nbSave(); nbCellFocus(b.id, fr, fc, 'end');
}
function nbDelBlock(b) {
  const i = nbIdx(b.id); nb.blocks.splice(i, 1);
  const nx = nb.blocks[i] || nb.blocks[i - 1]; nbCommit(nx && nx.id, 'end');
}
function nbTableMenu(anchor, b, r, c) {
  openMenu(anchor, [
    { icon: 'plus', label: '在上方插入列', run: () => nbTblOp(b, 'rowAbove', r, c) },
    { icon: 'plus', label: '在下方插入列', run: () => nbTblOp(b, 'rowBelow', r, c) },
    { icon: 'plus', label: '在左側插入欄', run: () => nbTblOp(b, 'colLeft', r, c) },
    { icon: 'plus', label: '在右側插入欄', run: () => nbTblOp(b, 'colRight', r, c) },
    { icon: 'check', label: b.head ? '取消標題列' : '第一列設為標題列', run: () => nbTblOp(b, 'head', r, c) },
    { icon: 'trash', label: '刪除此列', red: true, run: () => nbTblOp(b, 'delRow', r, c) },
    { icon: 'trash', label: '刪除此欄', red: true, run: () => nbTblOp(b, 'delCol', r, c) }
  ]);
}
function nbCellKey(e, cell, b, blkEl) {
  const r = +cell.dataset.r, c = +cell.dataset.c, R = b.rows.length, C = b.rows[0].length;
  const k = e.key.toLowerCase(), mod = e.ctrlKey || e.metaKey;
  if (mod) {
    const fm = { b: 'bold', i: 'italic', u: 'underline', e: 'code' };
    if (fm[k] && !e.shiftKey) { e.preventDefault(); nbFormat(fm[k]); }
    else if (e.shiftKey && k === 's') { e.preventDefault(); nbFormat('strikeThrough'); }
    else if (e.shiftKey && k === 'h') { e.preventDefault(); nbFormat('mark'); }
    return;
  }
  if (k === 'tab') {
    e.preventDefault();
    let nr = r, nc = c + (e.shiftKey ? -1 : 1);
    if (nc >= C) { nc = 0; nr++; } if (nc < 0) { nc = C - 1; nr--; }
    if (nr < 0) return;
    if (nr >= R) { nbTblOp(b, 'rowBelow', R - 1, 0); nbCellFocus(b.id, nr, 0, 'start'); return; }
    nbCellFocus(b.id, nr, nc, 'end'); return;
  }
  if (k === 'enter' && !e.shiftKey) {
    e.preventDefault();
    if (r + 1 >= R) { nbTblOp(b, 'rowBelow', r, c); return; }
    nbCellFocus(b.id, r + 1, c, 'end'); return;
  }
  if (k === 'arrowup' && !e.shiftKey && nbLineEdge(cell, -1)) { e.preventDefault(); if (r > 0) nbCellFocus(b.id, r - 1, c, 'end'); else nbMoveVert(blkEl, -1); return; }
  if (k === 'arrowdown' && !e.shiftKey && nbLineEdge(cell, 1)) { e.preventDefault(); if (r < R - 1) nbCellFocus(b.id, r + 1, c, 'start'); else nbMoveVert(blkEl, 1); return; }
  if (k === 'arrowleft' && !e.shiftKey && nbAtStart(cell) && c > 0) { e.preventDefault(); nbCellFocus(b.id, r, c - 1, 'end'); return; }
  if (k === 'arrowright' && !e.shiftKey && nbAtEnd(cell) && c < C - 1) { e.preventDefault(); nbCellFocus(b.id, r, c + 1, 'start'); return; }
  if (k === 'escape') cell.blur();
}
function nbColResize(e, handle) {
  e.preventDefault(); e.stopPropagation();
  const b = nbGet(handle.closest('.nb-b').dataset.id), c = +handle.dataset.c;
  const col = handle.closest('table').querySelectorAll('col')[c], sx = e.clientX, sw = b.cw[c] || NB_COLW;
  handle.setPointerCapture(e.pointerId); nbSyncFocused(); nbPushHist();
  const tbl = handle.closest('table');
  const mv = ev => { const w = clamp(sw + ev.clientX - sx, 60, 900); col.style.width = w + 'px'; tbl.style.width = nbTblWidth(b.cw.map((v, i) => i === c ? w : v)) + 'px'; };
  const up = ev => {
    handle.removeEventListener('pointermove', mv); handle.removeEventListener('pointerup', up);
    b.cw[c] = Math.round(clamp(sw + ev.clientX - sx, 60, 900)); nbSave();
  };
  handle.addEventListener('pointermove', mv); handle.addEventListener('pointerup', up);
}

function nbFocus(id, pos = 'end') {
  const el = nbBlockEl(id); if (!el) return;
  const b = nbGet(id);
  if (b && b.t === 'table') { const last = pos === 'end'; nbCellFocus(id, last ? b.rows.length - 1 : 0, last ? b.rows[0].length - 1 : 0, last ? 'end' : 'start'); return; }
  const c = el.querySelector('.nb-c');
  if (!c) { el.querySelector('[tabindex="0"]')?.focus(); return; }
  c.focus();
  nbSetCaret(c, pos === 'end' ? c.textContent.length : pos === 'start' ? 0 : pos);
}
function nbCommit(focusId, pos) { nbRender(); if (focusId) nbFocus(focusId, pos); nbSave(); }

/* ---------- 區塊操作 ---------- */
function nbSplit(c) {
  const s = getSelection(), r = s.getRangeAt(0); r.deleteContents();
  const tail = document.createRange(); tail.setStart(r.endContainer, r.endOffset); tail.setEnd(c, c.childNodes.length);
  const box = document.createElement('div'); box.append(tail.extractContents());
  return nbHasContent(box) ? nbClean(box.innerHTML) : '';
}
function nbEnter(c, b) {
  nbPushHist();
  if (NB_CONT[b.t] && !nbHasContent(c)) { if (b.ind > 0) { b.ind--; if (b.out != null && b.ind <= b.out) delete b.out; } else { b.t = 'p'; b.ck = false; } nbCommit(b.id, 'start'); return; }
  const atStartWithText = nbCaret(c) === 0 && nbHasContent(c) && !b.t.startsWith('h');
  const after = nbSplit(c); b.h = nbClean(c.innerHTML);
  let t = NB_CONT[b.t] || 'p', ind = b.ind;
  const i = nbIdx(b.id); let j = i + 1;
  if (b.t === 'toggle') { if (b.col) j = i + nbGroupLen(i); else { t = 'p'; ind = b.ind + 1; } }
  if (atStartWithText) { // 游標在開頭：在上方插入空白區塊（像 Notion）
    const nk = { id: nbid(), t: b.t === 'toggle' ? 'toggle' : (NB_CONT[b.t] || 'p'), h: '', ind: b.ind, ...(b.out != null ? { out: b.out } : {}) };
    b.h = after; nb.blocks.splice(i, 0, nk); nbCommit(b.id, 'start'); return;
  }
  const nk = { id: nbid(), t, h: after, ind, ...(b.out != null && j === i + 1 ? { out: b.out } : {}) }; // 清單外縮排的那一行按 Enter，新的一行同樣在清單外
  nb.blocks.splice(j, 0, nk); nbCommit(nk.id, 'start');
}
function nbBackspace(c, b) {
  nbPushHist(); b.h = nbClean(c.innerHTML);
  if (b.t !== 'p') { b.t = 'p'; b.ck = false; b.col = false; nbCommit(b.id, 'start'); return; }
  if (b.ind > 0) { b.ind--; if (b.out != null && b.ind <= b.out) delete b.out; nbCommit(b.id, 'start'); return; }
  const prevEl = c.closest('.nb-b').previousElementSibling;
  if (!prevEl) { nb.hist.pop(); return; }
  const pb = nbGet(prevEl.dataset.id);
  if (pb.t === 'table' || pb.t === 'page') { nb.hist.pop(); nbFocus(pb.id, 'end'); return; } // 頁面連結不直接刪除，先選取它
  if (pb.t === 'hr' || pb.t === 'img') { nb.blocks.splice(nbIdx(pb.id), 1); nbCommit(b.id, 'start'); return; }
  const L = nbText(pb.h).length;
  pb.h = nbClean((pb.h || '') + (b.h || ''));
  nb.blocks.splice(nbIdx(b.id), 1); nbCommit(pb.id, L);
}
function nbDeleteFwd(c, b) {
  const nextEl = c.closest('.nb-b').nextElementSibling; if (!nextEl) return;
  nbPushHist(); b.h = nbClean(c.innerHTML);
  const nx = nbGet(nextEl.dataset.id);
  if (nx.t === 'table' || nx.t === 'page') { nb.hist.pop(); nbFocus(nx.id, 'start'); return; }
  if (nx.t === 'hr' || nx.t === 'img') { nb.blocks.splice(nbIdx(nx.id), 1); nbCommit(b.id, 'end'); return; }
  const L = nbText(b.h).length;
  b.h = nbClean((b.h || '') + (nx.h || '')); nb.blocks.splice(nbIdx(nx.id), 1); nbCommit(b.id, L);
}
function nbIndent(b, d, c) {
  const i = nbIdx(b.id), len = nbGroupLen(i);
  if (d > 0) { if (i === 0 || b.ind >= 8) return; } // 和文書軟體一樣：Tab 一律往後一層（第一行除外，最多 8 層）
  else if (b.ind === 0) return;
  nbPushHist();
  const off = c ? nbCaret(c) : 'end';
  if (c) b.h = nbClean(c.innerHTML);
  // 清單展開時 Tab 縮進去 → 在清單裡；清單收合時 Tab 縮進去 → 只是縮排，不在清單裡
  if (d > 0) { const esc = nbCollapsedAbove(i, b.ind + 1); if (esc != null) b.out = esc; else delete b.out; }
  for (let k = i; k < i + len; k++) {
    const x = nb.blocks[k]; x.ind = Math.max(0, x.ind + d);
    if (x !== b && x.out != null) x.out = Math.max(0, x.out + d);
  }
  if (b.out != null && b.ind <= b.out) delete b.out; // 退到跟清單同一層或更外面：本來就不在清單裡
  nbCommit(b.id, off);
}
function nbMoveVert(blkEl, dir) {
  const tgt = dir < 0 ? blkEl.previousElementSibling : blkEl.nextElementSibling; if (!tgt) return false;
  const tb = nbGet(tgt.dataset.id);
  if (tb && tb.t === 'table') { nbCellFocus(tb.id, dir < 0 ? tb.rows.length - 1 : 0, 0, dir < 0 ? 'end' : 'start'); return true; }
  const c = tgt.querySelector('.nb-c');
  if (!c) { tgt.querySelector('[tabindex="0"]')?.focus(); return true; }
  const rc = nbCaretRect(), br = c.getBoundingClientRect(), lh = parseFloat(getComputedStyle(c).lineHeight) || 24;
  const x = clamp(rc ? rc.left : br.left, br.left + 1, br.right - 1), y = dir < 0 ? br.bottom - lh / 2 : br.top + lh / 2;
  c.focus();
  const r = document.caretRangeFromPoint && document.caretRangeFromPoint(x, y);
  if (r && c.contains(r.startContainer)) { const s = getSelection(); s.removeAllRanges(); s.addRange(r); }
  else nbSetCaret(c, dir < 0 ? c.textContent.length : 0);
  return true;
}
function nbConvert(b, t) {
  nbPushHist(); nbSyncFocused();
  if (t === 'table') { Object.assign(b, nbNewTable(b.ind, b.h || ''), { id: b.id }); nbRender(); nbFitTable(b); nbSave(); nbCellFocus(b.id, 0, 0, 'end'); return; }
  if (t === 'hr') { b.t = 'hr'; b.h = ''; const i = nbIdx(b.id); const nk = { id: nbid(), t: 'p', h: '', ind: b.ind }; nb.blocks.splice(i + 1, 0, nk); nbCommit(nk.id, 'start'); return; }
  if (t === 'page') { // 這個區塊的文字成為新頁面的標題
    const title = nbText(b.h).trim(); b.t = 'page'; b.pid = nbNewPage(title); b.h = ''; b.ck = false; b.col = false;
    nbRender(); nbSave();
    if (!title) nbOpenPage(b.pid, 'title'); else nbFocus(b.id);
    return;
  }
  b.t = t; b.ck = false; b.col = false; nbCommit(b.id, 'end');
}
function nbInsertAfter(b, nk) {
  const i = nbIdx(b.id); const j = b.t === 'toggle' && b.col ? i + nbGroupLen(i) : i + 1;
  nb.blocks.splice(j, 0, nk);
}

// Markdown 快捷輸入
const NB_MD = { '#': 'h1', '##': 'h2', '###': 'h3', '-': 'ul', '*': 'ul', '+': 'ul', '1.': 'ol', '[]': 'todo', '[ ]': 'todo', '>': 'quote', '"': 'quote', '》': 'toggle' };
const nbNorm = s => s.replace(/[＃－＊＋［］＞．１”“。]/g, c => ({ '＃': '#', '－': '-', '＊': '*', '＋': '+', '［': '[', '］': ']', '＞': '>', '．': '.', '１': '1', '”': '"', '“': '"', '。': '.' }[c]));
function nbMarkdown(c, b, e) {
  if (e.inputType !== 'insertText') return false;
  const txt = c.textContent;
  if (e.data && /[ 　 ]$/.test(e.data) && b.t === 'p') {
    const off = nbCaret(c), head = nbNorm(txt.slice(0, off - 1));
    const t = NB_MD[head];
    if (!t) return false;
    nbPushHist();
    nbRange(c, 0, off).deleteContents();
    b.t = t; b.h = nbClean(c.innerHTML); nbCommit(b.id, 'start'); return true;
  }
  if (b.t === 'p' && /^(-{3,}|—{2,}|_{3,})$/.test(nbNorm(txt).trim())) {
    nbPushHist(); b.h = ''; nbConvert(b, 'hr'); nb.hist.pop(); return true;
  }
  return false;
}

/* ---------- 「/」指令選單 ---------- */
function nbSlashOpen(c, b, start, via) {
  nb.slash = { c, b, start, via, idx: 0, items: NB_CMDS };
  nbSlashUpdate();
}
function nbSlashClose() { nb.slash = null; $('#nbSlash').hidden = true; }
function nbSlashUpdate() {
  const s = nb.slash; if (!s) return;
  if (!document.body.contains(s.c)) return nbSlashClose();
  let q = '';
  if (!s.via) {
    const off = nbCaret(s.c), raw = s.c.textContent;
    if (off <= s.start || !/[\/／]/.test(raw[s.start] || '')) return nbSlashClose();
    q = raw.slice(s.start + 1, off).trim().toLowerCase();
    if (q.length > 12) return nbSlashClose();
  }
  s.items = NB_CMDS.filter(([k, label, desc, kw]) => !q || label.includes(q) || kw.includes(q) || desc.includes(q));
  if (!s.items.length && q.length > 2) return nbSlashClose();
  s.idx = clamp(s.idx, 0, Math.max(0, s.items.length - 1));
  const box = $('#nbSlash');
  box.innerHTML = `<div class="nb-sl-h">${q ? '搜尋：' + esc(q) : '基本區塊'}</div>` + (s.items.length ? s.items.map(([k, label, desc, , icn], i) =>
    `<button class="nb-sl-i ${i === s.idx ? 'on' : ''}" data-k="${k}"><span class="nb-sl-ic">${ICONS[icn] ? ic(icn) : icn === 'img' ? ic('upload') : esc(icn)}</span><span><div class="nb-sl-t">${label}</div><div class="nb-sl-d">${desc}</div></span></button>`).join('') : '<div class="nb-sl-empty">找不到符合的區塊</div>');
  box.hidden = false;
  const rc = nbCaretRect() || s.c.getBoundingClientRect();
  const h = box.offsetHeight, w = box.offsetWidth;
  box.style.left = clamp(rc.left, 8, innerWidth - w - 8) + 'px';
  box.style.top = (rc.bottom + h + 8 > innerHeight ? rc.top - h - 6 : rc.bottom + 6) + 'px';
  box.querySelector('.nb-sl-i.on')?.scrollIntoView({ block: 'nearest' });
}
function nbSlashKey(e) {
  const s = nb.slash; if (!s) return false;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); s.idx = (s.idx + (e.key === 'ArrowDown' ? 1 : -1) + s.items.length) % Math.max(1, s.items.length); nbSlashUpdate(); return true; }
  if (e.key === 'Enter' || e.key === 'Tab') { if (s.items.length) { e.preventDefault(); nbSlashSelect(s.items[s.idx][0]); return true; } nbSlashClose(); return false; }
  if (e.key === 'Escape') { e.preventDefault(); nbSlashClose(); return true; }
  return false;
}
function nbSlashSelect(k) {
  const s = nb.slash; nbSlashClose(); if (!s) return;
  nbPushHist();
  const c = s.c, b = s.b;
  c.focus();
  if (!s.via) { const off = nbCaret(c); nbRange(c, s.start, off).deleteContents(); }
  b.h = nbClean(c.innerHTML);
  const at = s.via ? nbText(b.h).length : s.start;
  if (k === 'pageref' || k === 'pick') {
    nbSetCaret(c, at); nbRememberRange(); nb.hist.pop();
    if (k === 'pageref') nbInsertRef(nbCurrentRef());
    else nbStartPick();
    return;
  }
  if (k === 'img') { nb.imgTarget = b.id; $('#nbImgFile').click(); nbSave(); return; }
  if (!nbHasContent(c)) { nb.hist.pop(); nbConvert(b, k); return; }
  if (k === 'hr') { const hr = { id: nbid(), t: 'hr', h: '', ind: b.ind }, nk = { id: nbid(), t: 'p', h: '', ind: b.ind }; nbInsertAfter(b, nk); nbInsertAfter(b, hr); nbCommit(nk.id, 'start'); return; }
  if (k === 'table') { const tb = nbNewTable(b.ind); nbInsertAfter(b, tb); nbRender(); nbFitTable(tb); nbSave(); nbCellFocus(tb.id, 0, 0, 'start'); return; }
  if (k === 'page') { const pg = { id: nbid(), t: 'page', pid: nbNewPage(), h: '', ind: b.ind }; nbInsertAfter(b, pg); nbRender(); nbSave(); nbOpenPage(pg.pid, 'title'); return; }
  const nk = { id: nbid(), t: k, h: '', ind: b.ind }; nbInsertAfter(b, nk); nbCommit(nk.id, 'start');
}

/* ---------- 文字格式工具列 ---------- */
function nbWrap(tag) {
  const s = getSelection(); if (!s.rangeCount || s.isCollapsed) return;
  const r = s.getRangeAt(0), anc = r.commonAncestorContainer, el = anc.nodeType === 1 ? anc : anc.parentElement;
  const c = el.closest('.nb-c'); if (!c) return;
  const ex = el.closest(tag);
  if (ex && c.contains(ex)) { ex.replaceWith(...ex.childNodes); }
  else { const w = document.createElement(tag); w.append(r.extractContents()); r.insertNode(w); const nr = document.createRange(); nr.selectNodeContents(w); s.removeAllRanges(); s.addRange(nr); }
}
function nbFormat(cmd, btn) {
  if (cmd === 'unlink') { nbUnlink(nb.fmtChips || []); $('#nbFmt').hidden = true; return; }
  if (cmd === 'lcolor') { const chips = nb.fmtChips || []; const cur = new Set(chips.map(a => a.dataset.c || 'green')); openMenu(btn, [nbColorRow(cur.size === 1 ? [...cur][0] : null, k => nbRecolor(chips, k))]); return; }
  const c = document.activeElement?.closest?.('#nbBlocks .nb-c, #nbBlocks .nb-cell'); if (!c) return;
  nbPushHist();
  if (cmd === 'code' || cmd === 'mark') nbWrap(cmd);
  else if (cmd === 'link') {
    const s = getSelection(); if (s.isCollapsed) return;
    const r = s.getRangeAt(0), label = r.toString().trim(); if (!label) return;
    r.deleteContents(); const chip = nbChip(nbCurrentRef(), label); r.insertNode(chip);
    const a = document.createRange(); a.setStartAfter(chip); a.collapse(true); s.removeAllRanges(); s.addRange(a);
  } else document.execCommand(cmd);
  nbSyncEl(c); nbSave(); nbFmtUpdate();
}
function nbFmtUpdate() {
  const box = $('#nbFmt'), s = getSelection();
  if (!s.rangeCount || s.isCollapsed) { box.hidden = true; return; }
  const r = s.getRangeAt(0), a = r.startContainer.nodeType === 1 ? r.startContainer : r.startContainer.parentElement;
  const c = a?.closest('#nbBlocks .nb-c, #nbBlocks .nb-cell');
  if (!c || !c.contains(r.endContainer)) { box.hidden = true; return; }
  if (!box.childElementCount) {
    box.innerHTML = `<button data-f="bold" title="粗體 (Ctrl+B)"><b>B</b></button><button data-f="italic" title="斜體 (Ctrl+I)"><i style="font-family:serif">I</i></button>
      <button data-f="underline" title="底線 (Ctrl+U)"><u>U</u></button><button data-f="strikeThrough" title="刪除線 (Ctrl+Shift+S)"><s>S</s></button>
      <button data-f="code" title="行內程式碼 (Ctrl+E)" style="font-family:Consolas,monospace;font-size:12.5px">&lt;/&gt;</button><button data-f="mark" title="螢光 (Ctrl+Shift+H)"><span style="background:#fbe48a;color:#2d2b28;padding:0 4px;border-radius:3px">A</span></button>
      <span class="sep"></span><button data-f="link" title="把選取文字連結到目前頁面">${ic('link')}連到本頁</button>
      <span class="sep lk"></span><button data-f="unlink" class="lk" title="取消選取範圍內的書中連結（保留文字）">取消連結</button>
      <button data-f="lcolor" class="lk" title="選取範圍內書中連結的顏色"><span class="lk-dot"></span>顏色</button>`;
  }
  // 選取範圍內有書中連結時，多出「取消連結」與「顏色」
  nb.fmtChips = [...c.querySelectorAll('.bref')].filter(a => r.intersectsNode(a));
  box.classList.toggle('has-link', nb.fmtChips.length > 0);
  box.hidden = false;
  const rc = r.getBoundingClientRect(), w = box.offsetWidth;
  box.style.left = clamp(rc.left + rc.width / 2 - w / 2, 8, innerWidth - w - 8) + 'px';
  box.style.top = Math.max(8, rc.top - box.offsetHeight - 8) + 'px';
}

/* ---------- 圖片 ---------- */
async function nbImageData(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image(); await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = url; });
    const s = Math.min(1, 1400 / Math.max(img.width, img.height));
    const cv = document.createElement('canvas'); cv.width = Math.round(img.width * s); cv.height = Math.round(img.height * s);
    const ctx = cv.getContext('2d');
    const png = file.type === 'image/png' && cv.width * cv.height < 700 * 700;
    if (!png) { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cv.width, cv.height); }
    ctx.drawImage(img, 0, 0, cv.width, cv.height);
    return cv.toDataURL(png ? 'image/png' : 'image/jpeg', .86);
  } finally { URL.revokeObjectURL(url); }
}
async function nbAddImage(file, afterId) {
  try {
    const src = await nbImageData(file);
    nbPushHist();
    const b = afterId && nbGet(afterId);
    const im = { id: nbid(), t: 'img', src, h: '', ind: b ? b.ind : 0 };
    if (b && b.t === 'p' && !nbText(b.h).trim() && !(b.h || '').includes('bref')) { Object.assign(b, { t: 'img', src, h: '' }); im.id = b.id; }
    else if (b) nbInsertAfter(b, im); else nb.blocks.push(im);
    const i = nbIdx(im.id), nk = { id: nbid(), t: 'p', h: '', ind: im.ind };
    if (!nb.blocks[i + 1]) nb.blocks.push(nk);
    nbCommit(nb.blocks[i + 1].id, 'start');
  } catch { toast('無法讀取這張圖片'); }
}

/* ---------- 區塊選單與拖曳 ---------- */
function nbBlockMenu(anchor, b) {
  if (b.t === 'table') {
    const lc = nb.lastCell && nb.lastCell.bid === b.id ? nb.lastCell : { r: 0, c: 0 };
    const r = Math.min(lc.r, b.rows.length - 1), c = Math.min(lc.c, b.rows[0].length - 1);
    openMenu(anchor, [
      { icon: 'plus', label: `在第 ${r + 1} 列下方插入列`, run: () => nbTblOp(b, 'rowBelow', r, c) },
      { icon: 'plus', label: `在第 ${c + 1} 欄右側插入欄`, run: () => nbTblOp(b, 'colRight', r, c) },
      { icon: 'check', label: b.head ? '取消標題列' : '第一列設為標題列', run: () => nbTblOp(b, 'head', r, c) },
      { icon: 'copy', label: '建立副本', run: () => { nbSyncFocused(); nbPushHist(); const i = nbIdx(b.id); const cp = { ...JSON.parse(JSON.stringify(b)), id: nbid() }; nb.blocks.splice(i + 1, 0, cp); nbCommit(cp.id, 'start'); } },
      { icon: 'move', label: '移到頁面…', run: () => nbMovePicker(anchor, b) },
      { icon: 'trash', label: '刪除表格', red: true, run: () => { nbPushHist(); nbDelBlock(b); } }
    ]);
    return;
  }
  const conv = (t, label) => ({ icon: 'text', label: '轉為' + label, run: () => nbConvert(b, t) });
  // 副本：子頁面也一併複製一份（不是指向同一頁）
  const dup = { icon: 'copy', label: '建立副本', run: () => { nbPushHist(); nbSyncFocused(); const i = nbIdx(b.id), len = nbGroupLen(i); const copy = JSON.parse(JSON.stringify(nb.blocks.slice(i, i + len))).map(x => ({ ...x, id: nbid(), ...(x.t === 'page' ? { pid: nbClonePage(x.pid) } : {}) })); nb.blocks.splice(i + len, 0, ...copy); nbCommit(copy[0].id, 'end'); } };
  const del = { icon: 'trash', label: '刪除', red: true, run: () => { nbPushHist(); const i = nbIdx(b.id); nb.blocks.splice(i, 1); const nx = nb.blocks[i] || nb.blocks[i - 1]; nbCommit(nx && nx.id, 'end'); } };
  const mv = { icon: 'move', label: '移到頁面…', run: () => nbMovePicker(anchor, b) };
  if (b.t === 'page') {
    openMenu(anchor, [{ icon: 'single', label: '開啟頁面', run: () => nbOpenPage(b.pid) }, dup, mv, { ...del, label: '刪除頁面（可用 Ctrl+Z 復原）' }]);
    return;
  }
  // 螢幕鍵盤沒有 Tab 鍵
  const ind = document.body.classList.contains('touch') ? [
    { icon: 'chevR', label: '縮排', run: () => { nbSyncFocused(); nbIndent(b, 1); } },
    ...(b.ind > 0 ? [{ icon: 'chevL', label: '減少縮排', run: () => { nbSyncFocused(); nbIndent(b, -1); } }] : [])
  ] : [];
  openMenu(anchor, [
    ...ind, dup, mv,
    conv('p', '文字'), conv('h1', '大標題'), conv('h2', '中標題'), conv('h3', '小標題'),
    conv('ul', '項目清單'), conv('todo', '待辦清單'), conv('toggle', '摺疊清單'), conv('quote', '引言'), conv('callout', '標註框'), conv('table', '表格'), conv('page', '頁面'),
    del
  ]);
}
// 把區塊（連同底下縮排的內容）放進摺疊清單，成為清單的最後一項；清單維持原本的展開／收合
function nbMoveIntoToggle(b, T) {
  const i = nbIdx(b.id), len = nbGroupLen(i), group = nb.blocks.slice(i, i + len);
  if (group.some(g => g.id === T.id)) return;
  nbPushHist();
  nb.blocks.splice(i, len);
  const ti = nbIdx(T.id), end = ti + nbGroupLen(ti), d = T.ind + 1 - b.ind;
  group.forEach(g => { g.ind = Math.max(0, g.ind + d); if (g !== b && g.out != null) g.out = Math.max(0, g.out + d); });
  delete b.out;
  nb.blocks.splice(end, 0, ...group);
  if (T.col) { nbRender(); nbSave(); } else nbCommit(b.id, 'end');
  toast(`已放進「${nbText(T.h).trim() || '摺疊清單'}」（Ctrl+Z 可復原）`, 2200);
}
function nbStartDrag(e, handle) {
  const blkEl = handle.closest('.nb-b'), b = nbGet(blkEl.dataset.id), host = $('#nbBlocks');
  const sy = e.clientY; let dragging = false, target = null, line = null, into = null, crumb = null;
  const i0 = nbIdx(b.id), groupIds = new Set(nb.blocks.slice(i0, i0 + nbGroupLen(i0)).map(g => g.id));
  handle.setPointerCapture(e.pointerId);
  const mv = ev => {
    if (!dragging) { if (Math.abs(ev.clientY - sy) < 4) return; dragging = true; nbSyncFocused(); blkEl.classList.add('dragging'); line = document.createElement('div'); line.className = 'nb-drop-line'; host.style.position = 'relative'; host.append(line); }
    const els = [...host.querySelectorAll(':scope > .nb-b')];
    // 放在「頁面」區塊的中間 → 移進那一頁；放在「摺疊清單」那一行的中間 → 放進清單；放在上方路徑 → 移到那一層頁面
    const over = els.find(el => { const r = el.getBoundingClientRect(); return ev.clientY > r.top + r.height * .2 && ev.clientY < r.bottom - r.height * .2; });
    const nInto = over && (over.classList.contains('t-page') || over.classList.contains('t-toggle')) && !groupIds.has(over.dataset.id) ? over : null;
    const nCrumb = document.elementFromPoint(ev.clientX, ev.clientY)?.closest?.('#nbCrumbs [data-pg]') || null;
    if (nInto !== into) { into?.classList.remove('drop-into'); into = nInto; into?.classList.add('drop-into'); }
    if (nCrumb !== crumb) { crumb?.classList.remove('over'); crumb = nCrumb; crumb?.classList.add('over'); }
    line.hidden = !!(into || crumb);
    target = els.find(el => { const r = el.getBoundingClientRect(); return ev.clientY < r.top + r.height / 2; }) || null;
    const hr = host.getBoundingClientRect();
    const y = target ? target.getBoundingClientRect().top - hr.top - 2 : (els.length ? els[els.length - 1].getBoundingClientRect().bottom - hr.top : 0);
    line.style.top = y + 'px';
    const sc = $('#nbScroll').getBoundingClientRect();
    if (ev.clientY < sc.top + 40) $('#nbScroll').scrollTop -= 12; else if (ev.clientY > sc.bottom - 40) $('#nbScroll').scrollTop += 12;
  };
  const up = () => {
    handle.removeEventListener('pointermove', mv); handle.removeEventListener('pointerup', up); handle.removeEventListener('pointercancel', up);
    if (!dragging) { nbBlockMenu(handle, b); return; }
    line?.remove(); blkEl.classList.remove('dragging'); into?.classList.remove('drop-into'); crumb?.classList.remove('over');
    if (into) { const tb = nbGet(into.dataset.id); if (tb.t === 'toggle') nbMoveIntoToggle(b, tb); else nbMoveToPage(b.id, tb.pid); return; }
    if (crumb) { nbMoveToPage(b.id, crumb.dataset.pg || null); return; }
    const i = nbIdx(b.id), len = nbGroupLen(i), group = nb.blocks.slice(i, i + len);
    const tid = target ? target.dataset.id : null;
    if (tid && group.some(g => g.id === tid)) return;
    nbPushHist();
    nb.blocks.splice(i, len);
    let j = tid ? nbIdx(tid) : nb.blocks.length;
    const prev = nb.blocks[j - 1], maxInd = prev ? prev.ind + 1 : 0, d = Math.min(b.ind, maxInd) - b.ind;
    group.forEach(g => { g.ind = Math.max(0, g.ind + d); if (g !== b && g.out != null) g.out = Math.max(0, g.out + d); });
    delete b.out; // 拖曳後依放下的位置（縮排）決定
    nb.blocks.splice(j, 0, ...group);
    nbCommit(b.id, 'end');
  };
  handle.addEventListener('pointermove', mv); handle.addEventListener('pointerup', up); handle.addEventListener('pointercancel', up);
}

/* ---------- 位置連結 ---------- */
function nbRememberRange() {
  const s = getSelection(); if (!s.rangeCount) return;
  const r = s.getRangeAt(0), a = r.startContainer.nodeType === 1 ? r.startContainer : r.startContainer.parentElement;
  const c = a?.closest('#nbBlocks .nb-c, #nbBlocks .nb-cell'); if (!c) return;
  nb.lastRange = r.cloneRange(); nb.lastEl = c; nb.lastBlock = c.closest('.nb-b').dataset.id;
  if (c.classList.contains('nb-cell')) nb.lastCell = { bid: nb.lastBlock, r: +c.dataset.r, c: +c.dataset.c };
}
function nbStartPick() {
  nbShowPage(true);
  startPick(loc => { nbInsertRef(loc); toast(`已連結到第 ${loc.p} 頁的位置`, 1600); });
}
// 拖曳書頁上的筆記標記：放開後更新筆記本中對應連結的位置；沒有移動則視為點擊
function nbPinDrag(e, pin, ref, sheet) {
  if (e.button !== 0) return;
  e.preventDefault(); e.stopPropagation();
  const rect = sheet.getBoundingClientRect(), sx = e.clientX, sy = e.clientY;
  let moved = false, nx = ref.x, ny = ref.y;
  pin.setPointerCapture(e.pointerId);
  const mv = ev => {
    if (!moved && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 4) return;
    if (!moved) { moved = true; pin.classList.add('dragging'); }
    nx = clamp(ref.x + (ev.clientX - sx) / rect.width, 0, 1); ny = clamp(ref.y + (ev.clientY - sy) / rect.height, 0, 1);
    pin.style.left = nx * 100 + '%'; pin.style.top = ny * 100 + '%';
  };
  const up = () => {
    pin.removeEventListener('pointermove', mv); pin.removeEventListener('pointerup', up); pin.removeEventListener('pointercancel', up);
    pin.classList.remove('dragging');
    if (!moved) { nbReveal(ref.bid); return; }
    nbMoveRef(ref, +nx.toFixed(4), +ny.toFixed(4));
  };
  pin.addEventListener('pointermove', mv); pin.addEventListener('pointerup', up); pin.addEventListener('pointercancel', up);
}
function nbMoveRef(ref, x, y) {
  const here = (ref.pg ?? null) === nb.page;
  const b = nbBlocksIn(ref.pg ?? null).find(x => x.id === ref.bid); if (!b) return;
  nbSyncFocused(); if (here) nbPushHist(); // 連結在別的頁面時直接修改該頁資料
  const same = a => +a.dataset.p === ref.p && Math.abs(+a.dataset.x - ref.x) < 2e-4 && Math.abs(+a.dataset.y - ref.y) < 2e-4;
  const fix = html => {
    if (!html || !html.includes('bref')) return html;
    const t = document.createElement('template'); t.innerHTML = html; let hit = false;
    t.content.querySelectorAll('a.bref.loc').forEach(a => { if (same(a)) { a.dataset.x = x.toFixed(4); a.dataset.y = y.toFixed(4); hit = true; } });
    return hit ? t.innerHTML : html;
  };
  if (b.t === 'table') b.rows = b.rows.map(row => row.map(fix)); else b.h = fix(b.h);
  ref.x = x; ref.y = y;
  if (nb.open) nbRender();
  nbSave();
  toast('已移動筆記位置', 1200);
}
async function nbReveal(bid) {
  NB.toggle(true);
  // 筆記在別的頁面：先切換到那一頁
  if (nbIdx(bid) < 0) { const w = nbWalk().find(w => w.blocks.some(b => b.id === bid)); if (!w) return; nbOpenPage(w.pid); }
  // 若被收合在摺疊清單中，先展開
  let i = nbIdx(bid); if (i < 0) return;
  let cur = nb.blocks[i].ind, changed = false, lim = nb.blocks[i].out ?? Infinity;
  for (let k = i - 1; k >= 0 && cur > 0; k--) {
    const b = nb.blocks[k]; if (b.ind >= cur) continue;
    if (b.ind < lim && b.t === 'toggle' && b.col) { b.col = false; changed = true; } // 不在清單裡的就不用展開
    if (b.out != null) lim = Math.min(lim, b.out);
    cur = b.ind;
  }
  if (changed) { nbRender(); nbSave(); }
  const el = nbBlockEl(bid); if (!el) return;
  el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash');
}
// 要看書頁時讓出畫面：全寬就回到並排；窄螢幕（平板直式）筆記本蓋住書頁，先讓開。
// 點選位置（pick）只是暫時隱藏，保留游標位置，選好或取消（cancelPick）就回來
function nbShowPage(pick) {
  if ($('#reader').classList.contains('nb-full')) nbSetFull(false);
  if (!nb.open || (nbTouch() ? innerWidth > innerHeight : innerWidth > 900)) return; // 並排時看得到書頁，不用收起筆記本
  if (pick) $('#reader').classList.add('nb-peek'); else NB.toggle(false, true);
}
function nbSetFull(on) {
  $('#reader').classList.toggle('nb-full', on);
  setIcon($('#nbFullBtn'), on ? 'shrink' : 'expand');
  $('#nbFullBtn').title = on ? '回到並排檢視' : '專注寫作（全寬）';
}

// 書和筆記本左右並排。平板與手機橫放時預設各半（直放時筆記本蓋滿畫面，見 touch.css），螢幕窄所以兩邊可以縮到更小；電腦維持原本的範圍
const nbTouch = () => document.body.classList.contains('touch');
function nbPaneClamp(px, W) {
  if (!nbTouch()) return clamp(px, 320, Math.max(320, W - 360));
  const lo = Math.min(W / 2, Math.max(150, W * .22));
  return clamp(px, lo, W - lo);
}
function nbFitPane() {
  const W = $('.rbody').offsetWidth || innerWidth;
  $('#nbPane').style.width = Math.round(nbPaneClamp(prefs.get('nbw', nbTouch() ? .5 : .44) * W, W)) + 'px';
}

/* ---------- 公開介面 ---------- */
const NB = {
  load(book) {
    nb.book = book; nb.hist = []; nb.fut = []; nb.lastRange = null; nb.lastBlock = null; nb.saved = 0;
    nb.root = nbNormBlocks(nbBlocksOf(book));
    nb.pages = {};
    for (const [id, pg] of Object.entries(book.nb?.pages || {})) nb.pages[id] = { id, title: pg.title || '', blocks: nbNormBlocks(pg.blocks) };
    nb.page = null; nb.blocks = nb.root;
    // 連結已被刪除的頁面（上次關閉前沒有復原）就不再保留
    const live = new Set(nbWalk().map(w => w.pid));
    for (const id of Object.keys(nb.pages)) if (!live.has(id)) delete nb.pages[id];
    const cur = book.nb?.cur; if (cur && nb.pages[cur]) { nb.page = cur; nb.blocks = nb.pages[cur].blocks; }
    nb.lastCell = null; nb.lastEl = null;
    nb.refs = nbComputeRefs();
    nbRenderHead();
    nbSetFull(false);
    if (nb.open) nbRender();
  },
  unload() { nbSlashClose(); $('#nbFmt').hidden = true; nb.book = null; nb.blocks = []; nb.root = []; nb.pages = {}; nb.page = null; nb.refs = new Map(); $('#nbBlocks').replaceChildren(); },
  flush() { nbSyncFocused(); nbStash(); if (nb.book && nb.book.nb) { nb.book.nb.blocks = nb.root; nb.book.nb.pages = nb.pages; nb.book.nb.cur = nb.page; } },
  toggle(force, silent) {
    const rd = $('#reader'), on = force ?? !rd.classList.contains('nb-open');
    if (!on) { nbSyncFocused(); nbSlashClose(); $('#nbFmt').hidden = true; nbSetFull(false); }
    nb.open = on;
    rd.classList.toggle('nb-open', on); $('#nbBtn').classList.toggle('on', on);
    if (on) {
      nbFitPane();
      nbRenderHead(); nbRender();
      if (!silent && nb.blocks.length === 1 && !nb.blocks[0].h) setTimeout(() => nbFocus(nb.blocks[0].id, 'start'), 50);
    }
    if (!silent) prefs.set('nbOpen', on);
  },
  drawMarkers(layer, n) {
    if (!nb.book || !R.book || nb.book.id !== R.book.id) return;
    const refs = nb.refs.get(n); if (!refs || !refs.length) return;
    const pageRefs = [];
    for (const r of refs) {
      if (r.x == null) { pageRefs.push(r); continue; }
      const b = document.createElement('button'); b.className = 'nb-pin';
      b.style.left = r.x * 100 + '%'; b.style.top = r.y * 100 + '%';
      if (r.c && NB_LCOLORS[r.c]) b.style.setProperty('--pin', `var(--lc-${r.c})`); // 標記顏色跟著連結
      b.title = '筆記：' + (r.text || '').trim() + '\n（點一下開啟筆記，拖曳可移動位置）'; b.innerHTML = ic('notebook');
      b.addEventListener('click', e => e.stopPropagation());
      b.addEventListener('pointerdown', e => nbPinDrag(e, b, r, layer.parentElement));
      layer.append(b);
    }
    if (pageRefs.length) {
      const t = document.createElement('button'); t.className = 'nb-tab';
      t.innerHTML = ic('notebook') + pageRefs.length; t.title = '這一頁在筆記本中被引用 ' + pageRefs.length + ' 次（點擊查看）';
      let k = 0;
      t.addEventListener('pointerdown', e => e.stopPropagation());
      t.addEventListener('click', e => { e.stopPropagation(); nbReveal(pageRefs[k % pageRefs.length].bid); k++; });
      layer.append(t);
    }
  },
  addQuote(text, ref) {
    if (!nb.book) return;
    nbSyncFocused(); nbPushHist();
    const t = document.createElement('div'); t.textContent = text; const html = t.innerHTML.replace(/\n/g, '<br>');
    const blk = { id: nbid(), t: 'quote', h: html + ' ' + nbChip(ref).outerHTML, ind: 0 };
    nbPlaceNew(blk);
  },
  addFromAnno(a) {
    if (!nb.book) return;
    nbSyncFocused(); nbPushHist();
    let ref = { p: a.page, a: a.id }, t = 'p', body = '';
    if (a.type === 'hlrect') { ref.x = a.rects[0][0]; ref.y = a.rects[0][1]; t = 'quote'; body = a.text; }
    else if (a.type === 'ink') { ref.x = a.points[0][0]; ref.y = a.points[0][1]; body = a.mode === 'hl' ? '螢光標記' : '手寫筆記'; }
    else { ref.x = a.x; ref.y = a.y; body = (a.type === 'sticky' ? '便籤：' : '') + (a.text || ''); t = a.type === 'sticky' ? 'callout' : 'p'; }
    const d = document.createElement('div'); d.textContent = body;
    nbPlaceNew({ id: nbid(), t, h: d.innerHTML.replace(/\n/g, '<br>') + ' ' + nbChip(ref).outerHTML, ind: 0 });
  },
  blocksOf: nbBlocksOf,
  // 整本筆記本（含子頁面）轉成 Markdown：先是最上層頁面，子頁面依序接在後面，標題寫出所在路徑
  exportMarkdown(book) {
    const pages = book.nb?.pages || {}, seen = new Set(), parts = [];
    const name = id => (pages[id]?.title || '').trim() || '未命名頁面';
    (function visit(blocks, path) {
      const md = NB.toMarkdown(blocks, pages).trim();
      if (path.length) parts.push(`### 📄 ${path.map(name).join(' › ')}\n\n${md || '（空白頁面）'}`); else if (md) parts.push(md);
      for (const b of blocks || []) if (b.t === 'page' && pages[b.pid] && !seen.has(b.pid)) { seen.add(b.pid); visit(pages[b.pid].blocks, [...path, b.pid]); }
    })(nbBlocksOf(book), []);
    return parts.join('\n\n---\n\n');
  },
  toMarkdown(blocks, pages = {}) {
    const inline = html => {
      const t = document.createElement('template'); t.innerHTML = html || '';
      const conv = n => [...n.childNodes].map(ch => {
        if (ch.nodeType === 3) return ch.textContent.replace(/ /g, ' ');
        if (ch.nodeType !== 1) return '';
        const inner = conv(ch);
        switch (ch.tagName) {
          case 'B': case 'STRONG': return inner.trim() ? `**${inner}**` : inner;
          case 'I': case 'EM': return inner.trim() ? `*${inner}*` : inner;
          case 'S': case 'STRIKE': return `~~${inner}~~`;
          case 'CODE': return '`' + inner + '`';
          case 'MARK': return `==${inner}==`;
          case 'BR': return '  \n';
          case 'A': return /^第 \d+ 頁$/.test(ch.textContent) ? `（p.${ch.dataset.p}）` : `${ch.textContent}（p.${ch.dataset.p}）`;
          default: return inner;
        }
      }).join('');
      return conv(t.content);
    };
    const out = [], nums = []; let prevList = false;
    for (const b of blocks || []) {
      const ind = b.ind || 0, pad = '  '.repeat(ind), txt = inline(b.h);
      nums.length = ind + 1; for (let k = 0; k <= ind; k++) if (nums[k] == null) nums[k] = 0;
      if (b.t === 'ol') nums[ind]++; else nums[ind] = 0;
      const isList = ['ul', 'ol', 'todo', 'toggle'].includes(b.t);
      let line;
      switch (b.t) {
        case 'h1': line = '# ' + txt; break; case 'h2': line = '## ' + txt; break; case 'h3': line = '### ' + txt; break;
        case 'ul': line = pad + '- ' + txt; break;
        case 'ol': line = pad + nums[ind] + '. ' + txt; break;
        case 'todo': line = pad + `- [${b.ck ? 'x' : ' '}] ` + txt; break;
        case 'toggle': line = pad + '- ▸ ' + txt; break;
        case 'quote': line = '> ' + txt.replace(/\n/g, '\n> '); break;
        case 'callout': line = '> 💡 ' + txt.replace(/\n/g, '\n> '); break;
        case 'hr': line = '---'; break;
        case 'img': line = '（圖片）'; break;
        case 'page': line = pad + `📄 **${(pages[b.pid]?.title || '').trim() || '未命名頁面'}**（子頁面，內容在下方）`; break;
        case 'table': {
          const cell = h => inline(h).replace(/\|/g, '\\|').replace(/ {2}\n|\n/g, '<br>').trim();
          const rows = (b.rows || []).map(r => '| ' + r.map(cell).join(' | ') + ' |');
          rows.splice(1, 0, '|' + (b.rows[0] || []).map(() => ' --- ').join('|') + '|');
          line = rows.join('\n'); break;
        }
        default: line = (ind ? pad : '') + txt;
      }
      if (out.length && !(isList && prevList)) out.push('');
      out.push(line); prevList = isList;
    }
    return out.join('\n').replace(/\n{3,}/g, '\n\n');
  }
};
function nbPlaceNew(blk) {
  // 插在最後編輯的區塊之後；否則放在最後（取代結尾的空白段落）
  let i = nb.lastBlock ? nbIdx(nb.lastBlock) : -1;
  if (i >= 0) nb.blocks.splice(i + nbGroupLen(i), 0, blk);
  else {
    const last = nb.blocks[nb.blocks.length - 1];
    if (last && last.t === 'p' && !last.h) nb.blocks.splice(nb.blocks.length - 1, 0, blk); else nb.blocks.push(blk);
  }
  const j = nbIdx(blk.id);
  if (!nb.blocks[j + 1]) nb.blocks.push({ id: nbid(), t: 'p', h: '', ind: 0 });
  nb.lastBlock = blk.id; nb.lastRange = null;
  NB.toggle(true);
  nbRender(); nbSave();
  toast('已加到筆記本', 1400);
  setTimeout(() => nbReveal(blk.id), 60);
}

/* ---------- 事件 ---------- */
(function bind() {
  const host = $('#nbBlocks');
  const imgInput = document.createElement('input'); imgInput.type = 'file'; imgInput.accept = 'image/*'; imgInput.id = 'nbImgFile'; imgInput.hidden = true;
  document.body.append(imgInput);
  imgInput.onchange = () => { const f = imgInput.files[0]; imgInput.value = ''; if (f) nbAddImage(f, nb.imgTarget); };

  host.addEventListener('keydown', e => {
    e.stopPropagation();
    if (e.isComposing || e.keyCode === 229) return;
    if (nb.slash && nbSlashKey(e)) return;
    const blkEl = e.target.closest('.nb-b'); if (!blkEl) return;
    const b = nbGet(blkEl.dataset.id); if (!b) return;
    const c = e.target.closest('.nb-c'), mod = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
    if (mod && k === 'z' && !e.shiftKey) { e.preventDefault(); nbUndo(); return; }
    if (mod && (k === 'y' || (k === 'z' && e.shiftKey))) { e.preventDefault(); nbRedo(); return; }
    const cell = e.target.closest('.nb-cell');
    if (cell) { nbCellKey(e, cell, b, blkEl); return; }
    if (b.t === 'table') return;
    if (!c) { // 分隔線／圖片／頁面連結
      if (k === 'enter' && b.t === 'page') { e.preventDefault(); nbOpenPage(b.pid); return; }
      if (k === 'backspace' || k === 'delete') { e.preventDefault(); nbPushHist(); const i = nbIdx(b.id); nb.blocks.splice(i, 1); const nx = nb.blocks[i - 1] || nb.blocks[i]; nbCommit(nx && nx.id, 'end'); }
      else if (k === 'enter') { e.preventDefault(); nbPushHist(); const nk = { id: nbid(), t: 'p', h: '', ind: b.ind }; nbInsertAfter(b, nk); nbCommit(nk.id, 'start'); }
      else if (k === 'arrowup' || k === 'arrowdown') { e.preventDefault(); nbMoveVert(blkEl, k === 'arrowup' ? -1 : 1); }
      return;
    }
    if (mod) {
      const fm = { b: 'bold', i: 'italic', u: 'underline', e: 'code' };
      if (fm[k] && !e.shiftKey) { e.preventDefault(); nbFormat(fm[k]); return; }
      if (e.shiftKey && k === 's') { e.preventDefault(); nbFormat('strikeThrough'); return; }
      if (e.shiftKey && k === 'h') { e.preventDefault(); nbFormat('mark'); return; }
      if (k === 'enter' && b.t === 'todo') { e.preventDefault(); nbPushHist(); b.ck = !b.ck; b.h = nbClean(c.innerHTML); nbCommit(b.id, nbCaret(c)); return; }
      if (k === 'enter' && b.t === 'toggle') { e.preventDefault(); nbPushHist(); b.col = !b.col; b.h = nbClean(c.innerHTML); nbCommit(b.id, nbCaret(c)); return; }
      return;
    }
    if (k === 'enter' && !e.shiftKey) { e.preventDefault(); nbEnter(c, b); return; }
    if (k === 'backspace' && nbAtStart(c)) { e.preventDefault(); nbBackspace(c, b); return; }
    if (k === 'delete' && nbAtEnd(c)) { e.preventDefault(); nbDeleteFwd(c, b); return; }
    if (k === 'tab') { e.preventDefault(); nbIndent(b, e.shiftKey ? -1 : 1, c); return; }
    if (k === 'arrowup' && !e.shiftKey && nbLineEdge(c, -1)) { if (nbMoveVert(blkEl, -1)) e.preventDefault(); return; }
    if (k === 'arrowdown' && !e.shiftKey && nbLineEdge(c, 1)) { if (nbMoveVert(blkEl, 1)) e.preventDefault(); return; }
    if (k === 'arrowleft' && !e.shiftKey && nbAtStart(c) && blkEl.previousElementSibling) { e.preventDefault(); nbFocus(blkEl.previousElementSibling.dataset.id, 'end'); return; }
    if (k === 'arrowright' && !e.shiftKey && nbAtEnd(c) && blkEl.nextElementSibling) { e.preventDefault(); nbFocus(blkEl.nextElementSibling.dataset.id, 'start'); return; }
    if (k === 'escape') { c.blur(); }
  });

  host.addEventListener('input', e => {
    const cell = e.target.closest('.nb-cell');
    if (cell) {
      if (!nb.burst) nbPushHist();
      clearTimeout(nb.burst); nb.burst = setTimeout(() => { nb.burst = null; }, 900);
      if (cell.innerHTML === '<br>') cell.innerHTML = '';
      const tb = nbGet(cell.closest('.nb-b').dataset.id);
      if (tb && tb.rows[+cell.dataset.r]) tb.rows[+cell.dataset.r][+cell.dataset.c] = cell.innerHTML;
      nbSave(); return;
    }
    const c = e.target.closest('.nb-c'); if (!c) return;
    const b = nbGet(c.closest('.nb-b').dataset.id); if (!b) return;
    if (!nb.burst) nbPushHist();
    clearTimeout(nb.burst); nb.burst = setTimeout(() => { nb.burst = null; }, 900);
    if (c.innerHTML === '<br>') c.innerHTML = '';
    b.h = c.innerHTML;
    $('#nbBlocks').classList.remove('only');
    if (!e.isComposing) {
      if (nbMarkdown(c, b, e)) return;
      if (nb.slash && nb.slash.via) nbSlashClose();
      if (e.data && /[\/／]$/.test(e.data)) nbSlashOpen(c, b, nbCaret(c) - 1, false);
      else if (nb.slash) nbSlashUpdate();
    }
    nbSave();
  });
  host.addEventListener('compositionend', e => {
    const c = e.target.closest('.nb-c'); if (!c) return;
    const b = nbGet(c.closest('.nb-b').dataset.id); if (!b) return;
    b.h = c.innerHTML;
    if (e.data && /[\/／]$/.test(e.data) && !nb.slash) nbSlashOpen(c, b, nbCaret(c) - 1, false);
    else if (nb.slash) nbSlashUpdate();
    nbSave();
  });

  host.addEventListener('paste', e => {
    const cell = e.target.closest('.nb-cell');
    if (cell) { // 儲存格：一般文字直接貼上；從試算表複製的多格內容會依序填入（必要時自動擴充欄列）
      e.preventDefault();
      const tb = nbGet(cell.closest('.nb-b').dataset.id); if (!tb) return;
      const text = (e.clipboardData.getData('text/plain') || '').replace(/\r/g, '');
      const grid = nbParseGrid(text);
      nbPushHist();
      if (!grid) { document.execCommand('insertText', false, text); nbSyncEl(cell); nbSave(); return; }
      const r0 = +cell.dataset.r, c0 = +cell.dataset.c;
      while (tb.rows.length < r0 + grid.length) tb.rows.push(Array(tb.rows[0].length).fill(''));
      const need = c0 + grid[0].length;
      if (need > tb.rows[0].length) { tb.rows.forEach(row => { while (row.length < need) row.push(''); }); while (tb.cw.length < need) tb.cw.push(NB_COLW); }
      grid.forEach((row, i) => row.forEach((v, j) => { tb.rows[r0 + i][c0 + j] = v; }));
      nbRender(); nbSave(); nbCellFocus(tb.id, r0 + grid.length - 1, c0 + grid[0].length - 1, 'end');
      return;
    }
    const c = e.target.closest('.nb-c'); if (!c) return;
    const b = nbGet(c.closest('.nb-b').dataset.id); if (!b) return;
    e.preventDefault();
    const img = [...(e.clipboardData?.items || [])].find(i => i.type.startsWith('image/'));
    if (img) { nbAddImage(img.getAsFile(), b.id); return; }
    const text = (e.clipboardData.getData('text/plain') || '').replace(/\r/g, '');
    if (!text) return;
    const grid = text.includes('\n') && nbParseGrid(text);
    if (grid) { // 貼上試算表 → 建立表格
      nbPushHist(); b.h = nbClean(c.innerHTML);
      const tb = { ...nbNewTable(b.ind), rows: grid, cw: nbFitCols(grid[0].length, b.ind) };
      if (!nbHasContent(c)) { Object.assign(b, tb, { id: b.id }); nbRender(); nbFitTable(b); nbSave(); nbCellFocus(b.id, 0, 0, 'end'); }
      else { nbInsertAfter(b, tb); nbRender(); nbFitTable(tb); nbSave(); nbCellFocus(tb.id, 0, 0, 'end'); }
      return;
    }
    nbPushHist();
    const lines = text.split('\n');
    document.execCommand('insertText', false, lines[0]);
    if (lines.length === 1) { b.h = nbClean(c.innerHTML); nbSave(); return; }
    const tail = nbSplit(c); b.h = nbClean(c.innerHTML);
    const toBlock = l => {
      let m, t = 'p', ck = false;
      if ((m = l.match(/^(#{1,3})\s+(.*)$/))) { t = 'h' + m[1].length; l = m[2]; }
      else if ((m = l.match(/^\s*[-*+•]\s+\[( |x)\]\s+(.*)$/i))) { t = 'todo'; ck = m[1].toLowerCase() === 'x'; l = m[2]; }
      else if ((m = l.match(/^\s*[-*+•]\s+(.*)$/))) { t = 'ul'; l = m[1]; }
      else if ((m = l.match(/^\s*\d+[.)]\s+(.*)$/))) { t = 'ol'; l = m[1]; }
      else if ((m = l.match(/^>\s?(.*)$/))) { t = 'quote'; l = m[1]; }
      else if (/^\s*-{3,}\s*$/.test(l)) return { id: nbid(), t: 'hr', h: '', ind: 0 };
      const d = document.createElement('div'); d.textContent = l;
      return { id: nbid(), t, ck, h: d.innerHTML, ind: b.ind };
    };
    const news = lines.slice(1).map(toBlock);
    const last = news[news.length - 1];
    const pos = last.t === 'hr' ? 'end' : nbText(last.h).length;
    if (last.t !== 'hr') last.h = nbClean(last.h + tail); else if (tail) news.push({ id: nbid(), t: 'p', h: tail, ind: b.ind });
    const i = nbIdx(b.id); nb.blocks.splice(i + 1, 0, ...news);
    nbCommit(news[news.length - 1].id, news[news.length - 1] === last ? pos : 'start');
  });

  host.addEventListener('contextmenu', e => {
    const chip = e.target.closest('.bref');
    if (chip) { e.preventDefault(); nbChipMenu(chip); return; }
    const cell = e.target.closest('.nb-cell'); if (!cell) return;
    e.preventDefault();
    const b = nbGet(cell.closest('.nb-b').dataset.id); if (!b) return;
    nbSyncEl(cell); nbTableMenu(cell, b, +cell.dataset.r, +cell.dataset.c);
  });
  host.addEventListener('pointerdown', e => {
    const rs = e.target.closest('.nb-colrs');
    if (rs && e.button === 0) { nbColResize(e, rs); return; }
    const drag = e.target.closest('.nb-drag');
    if (drag && e.button === 0) { e.preventDefault(); nbStartDrag(e, drag); }
  });
  host.addEventListener('click', e => {
    const chip = e.target.closest('.bref');
    if (chip) {
      e.preventDefault();
      const loc = { p: +chip.dataset.p, x: chip.dataset.x != null ? +chip.dataset.x : null, y: chip.dataset.y != null ? +chip.dataset.y : null, a: chip.dataset.a };
      nbShowPage(); revealLocation(loc);
      return;
    }
    const blkEl = e.target.closest('.nb-b'); if (!blkEl) return;
    const b = nbGet(blkEl.dataset.id); if (!b) return;
    if (b.t === 'page' && e.target.closest('.nb-page')) { nbOpenPage(b.pid); return; }
    if (e.target.closest('.nb-add')) {
      nbPushHist(); nbSyncFocused();
      const nk = { id: nbid(), t: 'p', h: '', ind: b.ind }; nbInsertAfter(b, nk); nbCommit(nk.id, 'start');
      const c = nbBlockEl(nk.id).querySelector('.nb-c'); nbSlashOpen(c, nk, 0, true);
      return;
    }
    if (e.target.closest('.nb-tadd-c')) { nbTblOp(b, 'colRight', 0, b.rows[0].length - 1); return; }
    if (e.target.closest('.nb-tadd-r')) { nbTblOp(b, 'rowBelow', b.rows.length - 1, 0); return; }
    if (e.target.closest('.nb-ck')) { nbPushHist(); nbSyncFocused(); b.ck = !b.ck; nbRender(); nbSave(); return; }
    if (e.target.closest('.nb-tg')) { nbSyncFocused(); b.col = !b.col; nbRender(); nbSave(); return; }
  });
  host.addEventListener('focusout', () => setTimeout(() => {
    if (!document.activeElement?.closest?.('#nbBlocks') && !document.activeElement?.closest?.('#nbSlash')) nbSlashClose();
  }, 120));

  $('#nbSlash').addEventListener('pointerdown', e => e.preventDefault());
  $('#nbSlash').addEventListener('click', e => { const it = e.target.closest('[data-k]'); if (it) nbSlashSelect(it.dataset.k); });
  $('#nbFmt').addEventListener('pointerdown', e => e.preventDefault());
  $('#nbFmt').addEventListener('click', e => { const f = e.target.closest('[data-f]'); if (f) nbFormat(f.dataset.f, f); });
  document.addEventListener('selectionchange', () => { if (!nb.open) return; nbRememberRange(); clearTimeout(nb.fmtT); nb.fmtT = setTimeout(nbFmtUpdate, 60); });
  $('#nbScroll').addEventListener('scroll', () => { $('#nbFmt').hidden = true; if (nb.slash) nbSlashClose(); });

  $('#nbTail').addEventListener('click', () => {
    const last = nb.blocks[nb.blocks.length - 1];
    if (last && last.t === 'p' && !nbText(last.h) && !(last.h || '').includes('bref')) { nbFocus(last.id, 'start'); return; }
    nbPushHist(); const nk = { id: nbid(), t: 'p', h: '', ind: 0 }; nb.blocks.push(nk); nbCommit(nk.id, 'start');
  });

  // 子頁面標題：直接在標題上編輯；Enter 跳到內文
  const title = $('#nbTitle');
  title.addEventListener('input', () => {
    if (!nb.page || !nb.pages[nb.page]) return;
    if (title.innerHTML === '<br>') title.innerHTML = '';
    nb.pages[nb.page].title = title.textContent.replace(/\s+/g, ' ');
    const last = $('#nbCrumbs .cur'); if (last) last.textContent = nbPageTitle(nb.page);
    nbSave();
  });
  title.addEventListener('keydown', e => {
    if (!nb.page) return;
    if (e.key === 'Enter' || e.key === 'ArrowDown') { e.preventDefault(); const f = nb.blocks[0]; if (f) nbFocus(f.id, 'start'); }
  });
  title.addEventListener('paste', e => { if (!nb.page) return; e.preventDefault(); document.execCommand('insertText', false, (e.clipboardData.getData('text/plain') || '').replace(/\s+/g, ' ')); });
  $('#nbCrumbs').addEventListener('click', e => { const b = e.target.closest('[data-pg]'); if (b) nbOpenPage(b.dataset.pg || null); });

  $('#nbBtn').onclick = () => NB.toggle();
  $('#nbCloseBtn').onclick = () => NB.toggle(false);
  $('#nbFullBtn').onclick = () => nbSetFull(!$('#reader').classList.contains('nb-full'));
  $('#nbRefBtn').onclick = () => nbInsertRef(nbCurrentRef());
  $('#nbPickBtn').onclick = () => nbStartPick();
  $('#nbMoreBtn').onclick = e => openMenu(e.currentTarget, [
    { icon: 'download', label: '匯出筆記（Markdown）', run: () => R.book && exportNotes(R.book) },
    { icon: 'undo', label: '復原 (Ctrl+Z)', run: nbUndo },
    { icon: 'link', label: '新連結的預設顏色…', run: () => openMenu($('#nbMoreBtn'), [nbColorRow(nbLinkColor(), c => { prefs.set('nbLinkColor', c); toast(`之後新增的書中連結會是${NB_LCOLORS[c]}色`, 1800); })]) },
    { icon: 'check', label: '展開全部摺疊', run: () => { nb.blocks.forEach(b => { if (b.t === 'toggle') b.col = false; }); nbRender(); nbSave(); } }
  ]);

  // 拖曳調整筆記本寬度
  $('#nbResizer').addEventListener('pointerdown', e => {
    e.preventDefault();
    const pane = $('#nbPane'), body = $('.rbody'), sx = e.clientX, sw = pane.offsetWidth, W = body.offsetWidth;
    document.body.classList.add('nb-resizing');
    const mv = ev => { pane.style.width = nbPaneClamp(sw - (ev.clientX - sx), W) + 'px'; };
    const up = () => {
      document.body.classList.remove('nb-resizing');
      removeEventListener('pointermove', mv); removeEventListener('pointerup', up); removeEventListener('pointercancel', up);
      prefs.set('nbw', pane.offsetWidth / W);
    };
    addEventListener('pointermove', mv); addEventListener('pointerup', up); addEventListener('pointercancel', up);
  });
})();
