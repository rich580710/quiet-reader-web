'use strict';
/* =====================================================================
   靜讀書房 — 平板觸控操作（只在網頁版、而且是觸控裝置時啟用；電腦版不受影響）
     ・雙指縮放、放大後單指捲動、左右滑動翻頁
     ・用過觸控筆之後，手寫筆／螢光筆／橡皮擦只認觸控筆，手指改成翻頁與捲動（防手掌誤觸）
     ・長按代替滑鼠右鍵
     ・選取文字：配合 iPad 的選取把手
   ===================================================================== */
(() => {
  if (!webHost || !(navigator.maxTouchPoints > 0)) return;
  document.body.classList.add('touch');
  // 固定頁面比例：避免點進輸入欄時 iPad 自動放大整個畫面（書頁縮放由下面的雙指手勢處理）
  $('meta[name=viewport]').content = 'width=device-width,initial-scale=1,maximum-scale=1,viewport-fit=cover';
  $('.foot-note').textContent = '書籍與筆記儲存在這台裝置上。按右上角的「同步」連結自己的 Google 雲端硬碟，就能和電腦共用書與筆記。';
  $('#restoreFile').removeAttribute('accept'); // iPad 不認得 .qrb，限制副檔名會變成無法選取
  addEventListener('gesturestart', e => e.preventDefault()); // Safari 的整頁縮放

  const DRAW = new Set(['pen', 'hl', 'eraser']), PLACE = new Set(['text', 'sticky']);
  const ANNO = '.anno-text,.anno-sticky,.sticky-card,.nb-pin,.nb-tab';
  let penUsed = prefs.get('penUsed', false);
  const fingers = new Map(); // 目前在書頁區的手指：pointerId → {x, y}
  let pan = null, pinch = null, tapAt = 0;

  const zoomed = () => stage.scrollWidth > stage.clientWidth + 4 || stage.scrollHeight > stage.clientHeight + 4;

  /* ---------- 雙指縮放：手勢中先用 CSS 預覽，放開後才重新繪製成清晰的書頁 ---------- */
  const spread2 = () => { const [a, b] = [...fingers.values()]; return { d: Math.hypot(a.x - b.x, a.y - b.y), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; };
  function pinchStart() {
    R.abortStroke?.(); // 第一根手指已經開始畫的線不算
    pan = null; sw = null; hideSel();
    const p = spread2(), r = $('#book').getBoundingClientRect();
    pinch = { d: Math.max(20, p.d), zoom: R.zoom, k: 1, fx: (p.x - r.left) / r.width, fy: (p.y - r.top) / r.height, x: p.x, y: p.y };
    $('#book').style.transformOrigin = `${pinch.fx * 100}% ${pinch.fy * 100}%`;
  }
  function pinchMove() {
    const p = spread2();
    pinch.k = clamp(pinch.zoom * p.d / pinch.d, 1, 3) / pinch.zoom;
    $('#book').style.transform = `translate(${p.x - pinch.x}px,${p.y - pinch.y}px) scale(${pinch.k})`;
    pinch.ex = p.x; pinch.ey = p.y;
  }
  async function pinchEnd() {
    const g = pinch; pinch = null;
    const book = $('#book');
    R.zoom = clamp(Math.round(g.zoom * g.k * 100) / 100, 1, 3);
    if (R.zoom !== g.zoom) await renderView();
    book.style.transform = ''; book.style.transformOrigin = '';
    // 讓手指下的那一點留在原來的位置
    const r = book.getBoundingClientRect();
    stage.scrollLeft += r.left + g.fx * r.width - (g.ex ?? g.x);
    stage.scrollTop += r.top + g.fy * r.height - (g.ey ?? g.y);
  }

  stage.addEventListener('pointerdown', e => {
    if (e.pointerType === 'pen') {
      if (!penUsed && DRAW.has(R.tool)) { penUsed = true; prefs.set('penUsed', true); toast('已偵測到觸控筆：畫線只認筆，手指用來翻頁和捲動', 3500); }
      R.abortStroke?.(); pan = null; // 手掌先碰到畫面時留下的線
      return;
    }
    if (e.pointerType !== 'touch') return;
    fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (fingers.size === 2 && !R.pick) { e.stopPropagation(); pinchStart(); return; }
    if (fingers.size > 2) { e.stopPropagation(); return; }
    if (R.pick || e.target.closest(ANNO)) return;
    // 手指不畫線（用觸控筆時），或文字／便籤工具（等確定是點一下才放）：手指負責翻頁與捲動
    if ((DRAW.has(R.tool) && penUsed) || PLACE.has(R.tool)) {
      e.stopPropagation();
      pan = { id: e.pointerId, x: e.clientX, y: e.clientY, lx: e.clientX, ly: e.clientY, t: Date.now(), zoomed: zoomed() };
    }
  }, true);
  stage.addEventListener('pointermove', e => {
    if (!fingers.has(e.pointerId)) return;
    fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch) { e.stopPropagation(); if (fingers.size >= 2) pinchMove(); return; }
    if (pan && pan.id === e.pointerId) {
      if (pan.zoomed) { stage.scrollLeft -= e.clientX - pan.lx; stage.scrollTop -= e.clientY - pan.ly; }
      pan.lx = e.clientX; pan.ly = e.clientY;
    }
  }, true);
  const lift = e => {
    if (!fingers.delete(e.pointerId)) return;
    if (pinch) { e.stopPropagation(); sw = null; if (fingers.size < 2) pinchEnd(); return; }
    if (!pan || pan.id !== e.pointerId) return;
    const g = pan; pan = null;
    if (e.type === 'pointercancel' || g.zoomed) return;
    const dx = e.clientX - g.x, dy = e.clientY - g.y;
    if (Math.hypot(dx, dy) < 10) tapAt = Date.now();
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5 && Date.now() - g.t < 900) dx < 0 ? next() : prev();
  };
  addEventListener('pointerup', lift, true); addEventListener('pointercancel', lift, true);

  // 文字與便籤：點一下才放。在 click 裡直接取得焦點，iPad 才會叫出鍵盤
  stage.addEventListener('click', e => {
    if (!PLACE.has(R.tool) || Date.now() - tapAt > 700 || e.target.closest(ANNO)) return;
    tapAt = 0;
    const sheet = e.target.closest('.sheet'); if (!sheet) return;
    const before = new Set([...R.annos.values()].flat());
    sheet.dispatchEvent(new PointerEvent('pointerdown', { clientX: e.clientX, clientY: e.clientY, button: 0, pointerType: 'mouse' }));
    const a = [...R.annos.values()].flat().find(x => !before.has(x)); if (!a) return;
    const body = $(`#book .anno-text[data-id="${a.id}"] .t-body`);
    if (body) editText(body); else $('#book .sticky-card textarea')?.focus();
  });

  /* 放大時交給系統捲動；沒有放大時由我們處理左右滑動 */
  const markZoomed = () => stage.classList.toggle('zoomed', zoomed());
  new MutationObserver(markZoomed).observe($('#book'), { childList: true, attributes: true, attributeFilter: ['style'] });

  /* ---------- 長按代替右鍵 ---------- */
  let hold = null, eatClick = 0;
  document.addEventListener('pointerdown', e => {
    clearTimeout(hold?.timer); hold = null;
    if (e.pointerType === 'mouse') return;
    const t = e.target.closest?.('#pbody .bm-item, #nbBlocks .bref'); if (!t) return;
    hold = { x: e.clientX, y: e.clientY, timer: setTimeout(() => {
      hold = null; eatClick = Date.now();
      t.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: e.clientX, clientY: e.clientY }));
    }, 500) };
  }, true);
  const drop = e => { if (hold && (e.type !== 'pointermove' || Math.hypot(e.clientX - hold.x, e.clientY - hold.y) > 8)) { clearTimeout(hold.timer); hold = null; } };
  ['pointermove', 'pointerup', 'pointercancel'].forEach(t => document.addEventListener(t, drop, true));
  document.addEventListener('click', e => { // 長按放開時的那一下不要再觸發點擊
    if (eatClick && Date.now() - eatClick < 1500 && !e.target.closest('.menu')) { e.preventDefault(); e.stopPropagation(); }
    eatClick = 0;
  }, true);

  /* ---------- 選取書頁文字：拖曳 iPad 的選取把手不會有放開的事件，改看選取範圍 ---------- */
  let popAt = 0, selTimer = null;
  selPop.addEventListener('pointerdown', () => { popAt = Date.now(); }, true);
  document.addEventListener('selectionchange', () => {
    if (!R.open || Date.now() - popAt < 800) return;
    clearTimeout(selTimer); selTimer = setTimeout(() => {
      if (Date.now() - popAt < 800) return;
      checkSelection();
      if (selPop.hidden) return;
      // 系統的「拷貝／查詢」在選取範圍上方，我們的放下方
      const r = getSelection().getRangeAt(0).getBoundingClientRect(), h = selPop.offsetHeight;
      selPop.style.top = (r.bottom + 18 + h < innerHeight - 60 ? r.bottom + 18 : Math.max(64, r.top - h - 64)) + 'px';
    }, 280);
  });

  /* ---------- 螢幕鍵盤：筆記本縮到鍵盤上方，游標才不會被蓋住 ---------- */
  const vv = window.visualViewport;
  if (vv) {
    const fit = () => {
      const kb = Math.max(0, Math.round(innerHeight - vv.height - vv.offsetTop));
      document.documentElement.style.setProperty('--kb', (kb > 80 ? kb : 0) + 'px');
    };
    vv.addEventListener('resize', fit); vv.addEventListener('scroll', fit);
  }
  // 旋轉螢幕：筆記本寬度依原來的比例重算
  addEventListener('resize', debounce(() => { if (nb.open) nbFitPane(); }, 100));
  // 書頁區與筆記本各自依「自己的寬度」調整版面（並排時和螢幕寬度無關）
  const sizes = new ResizeObserver(() => {
    const w = $('.rmain').offsetWidth, p = $('#nbPane').offsetWidth, c = $('#reader').classList;
    if (w) { c.toggle('rm-narrow', w <= 600); c.toggle('rm-tight', w <= 350); }
    if (p) c.toggle('nb-tight', p <= 340);
  });
  sizes.observe($('.rmain')); sizes.observe($('#nbPane'));
})();
