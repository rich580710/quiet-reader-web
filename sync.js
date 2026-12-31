'use strict';
/* =====================================================================
   靜讀書房 — 跨裝置同步
   兩種存放位置，內容與合併方式完全相同：
     ・Google 雲端硬碟（一般使用）：登入授權後，閱讀器直接呼叫 Drive API，
       檔案放在使用者雲端硬碟的「靜讀書房同步」資料夾；權限只限本程式自己建立的檔案
     ・本機同步資料夾（進階）：例如公司 NAS 上的共用資料夾，由 靜讀書房.exe 讀寫
   同步資料夾的內容：
     PDF/<書的編號>.pdf        PDF 本體（寫一次就不再改）
     裝置/<電腦編號>/快照.json  每台電腦只寫自己的快照，不會有兩台搶寫同一個檔案
   按「立即同步」：讀進其他電腦的快照逐筆合併 → 寫出自己的快照、補上傳缺少的 PDF。
   合併規則：
     ・註記、資料夾：比修改時間，新的贏
     ・書的資料分組比較（書名與資料夾／閱讀進度／書籤），各組新的贏
     ・刪除：留有「已刪除」紀錄，比刪除時間與修改時間
     ・筆記本：只有一邊改過就採用改過的；兩邊都改過就保留較新的，另一份放進子頁面「衝突副本」
   ===================================================================== */

const SYNC_CHUNK = 3 * 1024 * 1024; // 本機資料夾：PDF 分段讀寫的大小（3 的倍數，base64 不會斷在中間）
const SYNC_ROOT = '靜讀書房同步';
const sync = { busy: false };

// 電腦版由 靜讀書房.exe 提供；網頁版（平板）由 webhost.js 提供同名的函式
function syncHost() { try { return window.chrome?.webview?.hostObjects?.qrsync || webHost; } catch { return webHost; } }

// 字串雜湊（判斷兩份筆記本內容是否相同）
function syncHash(str) {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) { const c = str.charCodeAt(i); h1 = Math.imul(h1 ^ c, 2654435761); h2 = Math.imul(h2 ^ c, 1597334677); }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
}
// 筆記本內容的指紋（不含目前開在哪一頁、修改時間）
const syncNbSig = n => n ? syncHash(JSON.stringify([n.blocks || [], n.pages || {}])) : '';
// 一筆資料最後修改的時間（和刪除時間比較用）
const syncMt = (s, o) => s === 'books' ? Math.max(0, ...Object.values(o.mts || {}), o.nb?.updatedAt || 0, o.addedAt || 0) : (o.mt || 0);

const syncPdfPath = id => `PDF/${id}.pdf`;
const syncSnapPath = dev => `裝置/${dev}/快照.json`;

/* ---------- 存放位置一：本機同步資料夾（由 靜讀書房.exe 讀寫） ---------- */
function syncBlobToB64(blob) {
  return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).slice(String(r.result).indexOf(',') + 1)); r.onerror = () => rej(r.error); r.readAsDataURL(blob); });
}
async function syncB64ToBytes(b64) { return new Uint8Array(await (await fetch('data:application/octet-stream;base64,' + b64)).arrayBuffer()); }

function syncLocalStore(h) {
  return {
    kind: 'local',
    async listDirs(rel) { return JSON.parse(await h.ListDirs(rel)); },
    readText: rel => h.ReadText(rel),
    writeText: (rel, text) => h.WriteText(rel, text),
    fileSize: rel => h.FileSize(rel),
    del: rel => h.Delete(rel),
    async writePdf(id, blob) {
      const rel = syncPdfPath(id);
      for (let off = 0; off < blob.size || off === 0; off += SYNC_CHUNK) {
        await h.WriteChunk(rel, await syncBlobToB64(blob.slice(off, off + SYNC_CHUNK)), off === 0);
        if (blob.size === 0) break;
      }
      await h.Commit(rel);
    },
    async readPdf(id, size) {
      const parts = [], rel = syncPdfPath(id);
      for (let off = 0; off < size; off += SYNC_CHUNK) parts.push(await syncB64ToBytes(await h.ReadChunk(rel, off, Math.min(SYNC_CHUNK, size - off))));
      return new Blob(parts, { type: 'application/pdf' });
    }
  };
}

/* ---------- 存放位置二：Google 雲端硬碟（閱讀器直接呼叫 Drive API） ----------
   登入與權杖由 靜讀書房.exe 處理；這裡用權杖呼叫 Drive API。
   用「路徑」對應雲端上的資料夾與檔案，每次同步時把用到的資料夾內容列一次並暫存，減少呼叫次數。 */
const GD_API = 'https://www.googleapis.com/drive/v3', GD_UP = 'https://www.googleapis.com/upload/drive/v3';
const GD_FOLDER = 'application/vnd.google-apps.folder';
function syncDriveStore(h) {
  const lists = new Map(); // 資料夾路徑 → Map(名稱 → { id, size, folder })
  const folderIds = new Map(); // 資料夾路徑 → id（'' 是「靜讀書房同步」本身）
  const q = s => "'" + String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'";
  async function api(url, opt = {}, tries = 0) {
    let r;
    try {
      r = await fetch(url, { ...opt, headers: { ...(opt.headers || {}), Authorization: 'Bearer ' + await (tries === 1 ? h.GoogleTokenRefresh() : h.GoogleToken()) } });
    } catch (e) {
      if (e?.needLogin) throw e; // 網頁版：登入到期，重試沒有用
      if (tries < 3) { await new Promise(res => setTimeout(res, 800 * (tries + 1))); return api(url, opt, tries + 1); }
      throw new Error('連不上 Google 雲端硬碟，請確認網路連線');
    }
    if (r.status === 401 && tries === 0) return api(url, opt, 1);           // 權杖過期：換新的再試一次
    if ((r.status === 429 || r.status >= 500) && tries < 4) { await new Promise(res => setTimeout(res, 1000 * 2 ** tries)); return api(url, opt, tries + 1); }
    if (!r.ok) {
      let msg = `${r.status}`;
      try { const j = await r.json(); msg = j.error?.message || msg; } catch { }
      if (r.status === 403 && /storage quota|quota/i.test(msg)) throw new Error('Google 雲端硬碟空間已滿');
      throw new Error('Google 雲端硬碟回應錯誤：' + msg);
    }
    return r;
  }
  async function listChildren(parentId) {
    const out = new Map(); let page = '';
    do {
      const url = `${GD_API}/files?pageSize=1000&orderBy=createdTime&fields=nextPageToken,files(id,name,size,mimeType)&q=${encodeURIComponent(`${q(parentId)} in parents and trashed = false`)}${page ? '&pageToken=' + page : ''}`;
      const j = await (await api(url)).json();
      for (const f of j.files || []) if (!out.has(f.name)) out.set(f.name, { id: f.id, size: f.size != null ? +f.size : -1, folder: f.mimeType === GD_FOLDER }); // 同名只取最早建立的
      page = j.nextPageToken || '';
    } while (page);
    return out;
  }
  async function createFolder(name, parentId) {
    const r = await api(`${GD_API}/files?fields=id`, { method: 'POST', headers: { 'Content-Type': 'application/json; charset=UTF-8' }, body: JSON.stringify({ name, mimeType: GD_FOLDER, parents: [parentId] }) });
    return (await r.json()).id;
  }
  async function rootId() {
    if (folderIds.has('')) return folderIds.get('');
    const url = `${GD_API}/files?pageSize=10&orderBy=createdTime&fields=files(id)&q=${encodeURIComponent(`name = ${q(SYNC_ROOT)} and mimeType = '${GD_FOLDER}' and 'root' in parents and trashed = false`)}`;
    const j = await (await api(url)).json();
    const id = j.files?.[0]?.id || await createFolder(SYNC_ROOT, 'root');
    folderIds.set('', id); return id;
  }
  // 資料夾路徑 → id；create 為 true 時沿路建立缺少的資料夾
  async function folderId(path, create) {
    if (folderIds.has(path)) return folderIds.get(path);
    const parts = path.split('/'), name = parts.pop(), parent = parts.join('/');
    const pid = parent ? await folderId(parent, create) : await rootId();
    if (!pid) return null;
    const ent = (await listing(parent)).get(name);
    let id = ent?.folder ? ent.id : null;
    if (!id && create) { id = await createFolder(name, pid); (await listing(parent)).set(name, { id, size: -1, folder: true }); lists.set(path, new Map()); }
    if (id) folderIds.set(path, id);
    return id;
  }
  async function listing(path) {
    if (lists.has(path)) return lists.get(path);
    const id = path ? await folderId(path, false) : await rootId();
    const m = id ? await listChildren(id) : new Map();
    lists.set(path, m); return m;
  }
  const split = rel => { const i = rel.lastIndexOf('/'); return [i < 0 ? '' : rel.slice(0, i), rel.slice(i + 1)]; };
  async function find(rel) { const [dir, name] = split(rel); const e = (await listing(dir)).get(name); return e && !e.folder ? e : null; }
  // 新建或更新一個檔案的內容（小檔案用一次上傳，PDF 用可續傳上傳）
  async function upload(rel, blob, type) {
    const [dir, name] = split(rel), ex = await find(rel);
    const start = ex
      ? await api(`${GD_UP}/files/${ex.id}?uploadType=resumable&fields=id,size`, { method: 'PATCH', headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': type }, body: '{}' })
      : await api(`${GD_UP}/files?uploadType=resumable&fields=id,size`, { method: 'POST', headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': type }, body: JSON.stringify({ name, parents: [await folderId(dir, true)], mimeType: type }) });
    const loc = start.headers.get('Location');
    if (!loc) throw new Error('Google 雲端硬碟沒有提供上傳位置');
    const r = await fetch(loc, { method: 'PUT', headers: { 'Content-Type': type }, body: blob });
    if (!r.ok) throw new Error('上傳到 Google 雲端硬碟失敗（' + r.status + '）');
    const j = await r.json();
    (await listing(dir)).set(name, { id: j.id, size: blob.size, folder: false });
  }
  return {
    kind: 'google',
    async listDirs(rel) { return [...(await listing(rel)).entries()].filter(([, e]) => e.folder).map(([n]) => n); },
    async readText(rel) { const e = await find(rel); return e ? await (await api(`${GD_API}/files/${e.id}?alt=media`)).text() : null; },
    writeText: (rel, text) => upload(rel, new Blob([text], { type: 'application/json' }), 'application/json'),
    async fileSize(rel) { const e = await find(rel); return e ? e.size : -1; },
    async del(rel) {
      const e = await find(rel); if (!e) return;
      await api(`${GD_API}/files/${e.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json; charset=UTF-8' }, body: JSON.stringify({ trashed: true }) }); // 放進垃圾桶，30 天內可救回
      const [dir, name] = split(rel); (await listing(dir)).delete(name);
    },
    writePdf: (id, blob) => upload(syncPdfPath(id), blob, 'application/pdf'),
    async readPdf(id) {
      const e = await find(syncPdfPath(id));
      const b = await (await api(`${GD_API}/files/${e.id}?alt=media`)).blob();
      return new Blob([b], { type: 'application/pdf' });
    }
  };
}

// 目前使用的存放位置：已連結 Google 就用 Google，否則看有沒有設定本機同步資料夾
async function syncStore() {
  const h = syncHost(); if (!h) return null;
  try { if (await h.GoogleAvailable() && await h.GoogleAccount()) return syncDriveStore(h); } catch { }
  try { if (await h.Folder()) return syncLocalStore(h); } catch { }
  return null;
}

/* ---------- 筆記本合併 ---------- */
// nb.anc：這份筆記本「已經包含」的版本指紋。之後在這份上繼續編輯，紀錄會跟著保留，
// 別台電腦看到就知道這是接在它的版本後面改的，直接採用，不會誤判成兩邊都改過
const syncAddAnc = (n, ...sigs) => ({ ...n, anc: [...new Set([...(n.anc || []), ...sigs.filter(Boolean)])].slice(-60) });
function syncMergeNb(Ln, Rn, base, myName, remoteName) {
  if (!Rn) return { changed: false, base };
  const sR = syncNbSig(Rn);
  if (!Ln) return { nb: syncAddAnc(Rn, sR), changed: true, base: sR };
  const sL = syncNbSig(Ln);
  const has = (n, s) => (n.anc || []).includes(s);
  // 內容相同：記下雙方都有這個版本（quiet：使用者看不到的變動）
  if (sL === sR) return has(Ln, sR) ? { changed: false, base: sR } : { nb: syncAddAnc(Ln, sR), changed: true, quiet: true, base: sR };
  // 對方的版本已經包含我這份，或我這份自上次同步後沒改 → 採用對方的
  if (has(Rn, sL) || sL === base) return { nb: syncAddAnc(Rn, sR, sL), changed: true, base: sR };
  // 我這份已經包含對方的版本，或對方自上次同步後沒改 → 保留我的
  if (has(Ln, sR) || sR === base) return has(Ln, sR) ? { changed: false, base } : { nb: syncAddAnc(Ln, sR), changed: true, quiet: true, base };
  // 兩邊都改過：保留較新的，另一份放進「衝突副本」子頁面。
  // 編號與標題都由內容決定，兩台電腦各自合併會得到一模一樣的結果，不會越合越多份
  const tL = Ln.updatedAt || 0, tR = Rn.updatedAt || 0;
  const localWins = tL > tR || (tL === tR && sL > sR);
  const win = localWins ? Ln : Rn, lose = localWins ? Rn : Ln, sLose = localWins ? sR : sL;
  const loseName = localWins ? remoteName : myName, key = 'c' + sLose.slice(0, 10);
  const pmap = {}; for (const pid of Object.keys(lose.pages || {})) pmap[pid] = key + pid;
  const remap = blocks => (blocks || []).map(b => ({ ...b, id: key + b.id, ...(b.t === 'page' && pmap[b.pid] ? { pid: pmap[b.pid] } : {}) }));
  const when = new Date(lose.updatedAt || 0).toLocaleString('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
  const pages = { ...(win.pages || {}) };
  pages[key] = { id: key, title: `衝突副本（${loseName}，${when}）`, blocks: remap(lose.blocks) };
  for (const [pid, pg] of Object.entries(lose.pages || {})) pages[pmap[pid]] = { ...pg, id: pmap[pid], blocks: remap(pg.blocks) };
  const nbMerged = {
    blocks: [...(win.blocks || []), { id: key + 'ref', t: 'page', pid: key, h: '', ind: 0 }],
    pages, cur: Ln.cur || null, updatedAt: Math.max(tL, tR),
    anc: [...new Set([...(Ln.anc || []), ...(Rn.anc || []), sL, sR])].slice(-60)
  };
  return { nb: nbMerged, changed: true, conflict: true, base };
}

/* ---------- 書的資料合併 ---------- */
function syncMergeBook(L, Rb, myName, remoteName) {
  const out = { ...L }, mts = { ...(L.mts || {}) };
  let changed = false, shown = false; // shown：使用者看得到的內容有變（只更新同步紀錄不算）
  for (const g of ['info', 'prog', 'bm']) {
    const rt = Rb.mts?.[g] || 0;
    if (rt <= (mts[g] || 0)) continue;
    for (const k of new Set([...Object.keys(L), ...Object.keys(Rb)])) {
      if (bookGroupOf(k) !== g) continue;
      if (k in Rb) out[k] = Rb[k]; else delete out[k];
    }
    mts[g] = rt; changed = shown = true;
  }
  out.mts = mts;
  const r = syncMergeNb(L.nb, Rb.nb, L._sync?.nb, myName, remoteName);
  if (r.changed) { out.nb = r.nb; changed = true; if (!r.quiet) shown = true; }
  if (r.base && r.base !== L._sync?.nb) { out._sync = { ...(L._sync || {}), nb: r.base }; changed = true; }
  return changed ? { book: out, conflict: !!r.conflict, shown } : null;
}

/* ---------- 合併一台電腦的快照 ---------- */
async function syncMerge(store, snap, me, st) {
  const tombs = new Map((await DB.all('tombs')).map(t => [t.k, t]));
  const remoteName = snap.device?.name || '另一台電腦';
  // 同步途中打開的書（和它的註記）這次先不合併：閱讀器手上有它的資料，合併會互相蓋掉；下次同步再處理
  const held = (s, o) => !!o && !!R.holdId && (s === 'books' ? o.id : s === 'annos' ? o.bookId : null) === R.holdId;
  // 1. 刪除紀錄
  for (const t of snap.tombs || []) {
    if (!SYNCED.has(t.s)) continue;
    const lt = tombs.get(t.k); if (lt && lt.at >= t.at) continue;
    const cur = await DB.get(t.s, t.id);
    if (held(t.s, cur)) continue;
    if (cur && syncMt(t.s, cur) >= t.at) continue; // 這台在刪除之後又改過，保留
    if (cur) {
      await DB.del(t.s, t.id, t.at);
      if (t.s === 'books') { await DB.del('files', t.id); st.removed++; }
      else if (t.s === 'annos') st.annos++;
    } else await DB.putTomb(t);
    tombs.set(t.k, t);
  }
  const dead = (s, o) => { const t = tombs.get(s + ':' + o.id); return t && t.at >= syncMt(s, o); };
  // 2. 書櫃資料夾、註記：新的贏
  for (const s of ['folders', 'annos']) {
    for (const o of snap[s] || []) {
      if (dead(s, o) || held(s, o)) continue;
      const l = await DB.get(s, o.id);
      if (!l || (o.mt || 0) > (l.mt || 0)) { await DB.putRaw(s, o); if (s === 'annos') st.annos++; }
    }
  }
  // 3. 書
  for (const rb of snap.books || []) {
    if (dead('books', rb) || held('books', rb)) continue;
    const lb = await DB.get('books', rb.id);
    if (!lb) {
      const size = snap.files?.[rb.id];
      if (!size) continue;
      if (await store.fileSize(syncPdfPath(rb.id)) !== size) { st.waiting.add(rb.title); continue; } // PDF 還沒上傳完成或還沒同步到這台
      st.toast.set(`同步中：下載「${rb.title}」…`);
      await DB.put('files', { id: rb.id, blob: await store.readPdf(rb.id, size) });
      const sig = syncNbSig(rb.nb);
      const nb = { ...rb, ...(rb.nb ? { nb: syncAddAnc(rb.nb, sig) } : {}), _sync: { nb: sig } };
      await DB.putRaw('books', nb);
      st.added++; st.waiting.delete(rb.title);
      continue;
    }
    const m = syncMergeBook(lb, rb, me.name, remoteName);
    if (!m) continue;
    await DB.putRaw('books', m.book);
    // 另一台電腦把書移到「最近刪除」或還原：分開回報，不算「更新」
    if (!lb.deletedAt !== !m.book.deletedAt) { (m.book.deletedAt ? st.trashed : st.restored).add(rb.id); st.updated.delete(rb.id); continue; }
    if (m.shown) st.updated.add(rb.id);
    if (m.conflict) st.conflicts.add(m.book.title);
  }
}

async function syncBuildSnapshot(me) {
  // 把每份筆記本目前的版本記進它自己的紀錄：之後在這台繼續編輯，別台看得出是接在這一版後面改的，不會誤判成兩邊都改過
  for (const b of await DB.all('books')) {
    const s = syncNbSig(b.nb); if (!s || (b.nb.anc || []).includes(s)) continue;
    if (b.id !== R.holdId) await DB.putRaw('books', { ...b, nb: syncAddAnc(b.nb, s) });
    else if (R.book?.id === b.id && R.book.nb) { R.book.nb = syncAddAnc(R.book.nb, s); await saveMetaNow(); } // 正在看的書以閱讀器手上的資料為準
  }
  const books = (await DB.all('books')).map(b => { const c = { ...b }; delete c._sync; return c; });
  const files = {};
  for (const b of books) { const f = await DB.get('files', b.id); if (f) files[b.id] = f.blob.size; }
  return { app: 'quiet-reader-sync', version: 1, device: me, at: Date.now(), books, annos: await DB.all('annos'), folders: await DB.all('folders'), tombs: await DB.all('tombs'), files };
}

// 上傳這台的資料：雲端缺少的 PDF，以及自己的快照
async function syncUploadMine(store, me, say, st = { uploaded: 0 }) {
  const mine = await syncBuildSnapshot(me), need = [];
  for (const [id, size] of Object.entries(mine.files)) if (await store.fileSize(syncPdfPath(id)) !== size) need.push(id);
  for (const id of need) {
    const b = mine.books.find(x => x.id === id);
    say(`同步中：上傳 PDF（${st.uploaded + 1}/${need.length}）「${b?.title || ''}」…`);
    await store.writePdf(id, (await DB.get('files', id)).blob); st.uploaded++;
  }
  say('同步中：上傳筆記與註記…');
  await store.writeText(syncSnapPath(me.id), JSON.stringify(mine));
  sync.sent = syncContentSig(mine);
  return mine;
}
const syncContentSig = m => syncHash(JSON.stringify([m.books, m.annos, m.folders, m.tombs]));

/* ---------- 立即同步 ---------- */
async function syncNow(opts = {}) {
  const h = syncHost();
  if (!h || sync.busy) return false;
  if (R.open) { if (!opts.auto) toast('請先回到書櫃再同步'); return false; }
  // 網頁版登入到期：轉去登入，回來後自動接著同步。自動同步用不顯示畫面的方式登入，行不通才提醒
  if (webHost && !webHost.hasToken()) {
    if (!opts.auto) { webHost.login(); return false; }
    const idle = () => !R.holdId && !R.open && $('#modal').hidden && !document.activeElement?.closest?.('input,textarea'); // 正要看書或輸入時不要跳走
    if (await webHost.canSilent() && idle()) { webHost.login(true); return false; }
    if (!R.open) toast('修改已存在這台裝置，但還沒同步到雲端。請按右上角「同步」', 5000); syncUpdateBtn();
    return false;
  }
  sync.busy = true; $('#syncBtn').classList.add('busy');
  // 進度顯示：一般用提示框；關閉程式前的同步由「正在同步」對話框顯示
  const t = opts.progress || toast('同步中…', 0);
  const st = { toast: t, added: 0, removed: 0, annos: 0, updated: new Set(), trashed: new Set(), restored: new Set(), conflicts: new Set(), waiting: new Set(), uploaded: 0 };
  try {
    const store = await syncStore();
    if (!store) throw new Error('還沒有連結 Google 雲端硬碟');
    const me = { id: await h.DeviceId(), name: await h.DeviceName() };
    // 下載：讀進其他電腦的快照並合併
    t.set('同步中：讀取其他電腦的資料…');
    const snaps = [];
    for (const d of await store.listDirs('裝置')) {
      if (d === me.id) continue;
      const txt = await store.readText(syncSnapPath(d)); if (!txt) continue;
      try { const s = JSON.parse(txt); if (s.app === 'quiet-reader-sync') snaps.push(s); } catch { /* 可能還沒寫完，下次再讀 */ }
    }
    snaps.sort((a, b) => (a.at || 0) - (b.at || 0));
    for (const s of snaps) { t.set(`同步中：合併「${s.device?.name || '另一台電腦'}」的資料…`); await syncMerge(store, s, me, st); }
    // 「最近刪除」超過保留期限的書：合併完才清，才不會刪掉另一台電腦剛還原的書
    await purgeTrash();
    // 上傳：缺少的 PDF 與自己的快照
    const mine = await syncUploadMine(store, me, s => t.set(s), st);
    // 清理：已被刪除、而且所有電腦的快照都不再用到的 PDF
    const used = new Set(), gone = new Set();
    for (const s of [mine, ...snaps]) { (s.books || []).forEach(b => used.add(b.id)); (s.tombs || []).forEach(x => { if (x.s === 'books') gone.add(x.id); }); }
    for (const id of gone) if (!used.has(id)) await store.del(syncPdfPath(id));
    prefs.set('syncAt', Date.now());
    await loadShelf();
    t.close();
    const parts = [];
    if (st.added) parts.push(`新增 ${st.added} 本書`);
    if (st.updated.size) parts.push(`更新 ${st.updated.size} 本書`);
    if (st.trashed.size) parts.push(`${st.trashed.size} 本書移到「最近刪除」`);
    if (st.restored.size) parts.push(`還原 ${st.restored.size} 本書`);
    if (st.removed) parts.push(`永久刪除 ${st.removed} 本書`);
    if (st.annos) parts.push(`${st.annos} 筆註記有變動`);
    if (st.uploaded) parts.push(`上傳 ${st.uploaded} 個 PDF`);
    if (opts.exit) {
      // 程式要關閉了：衝突副本的提醒留到下次開啟時再顯示
      if (st.conflicts.size) prefs.set('syncPendingConflicts', [...new Set([...prefs.get('syncPendingConflicts', []), ...st.conflicts])]);
      return true;
    }
    // 自動同步沒有任何變動時不打擾；手動同步一律回報結果
    if (parts.length || !opts.auto) toast(`${opts.auto ? '已自動同步' : '同步完成'}${parts.length ? '：' + parts.join('、') : '，沒有需要更新的資料'}`, 4000);
    const conflicts = [...new Set([...prefs.get('syncPendingConflicts', []), ...st.conflicts])];
    prefs.set('syncPendingConflicts', []);
    if (conflicts.length) await modal({
      title: '筆記本有衝突副本', cancel: '關閉', ok: '知道了',
      html: `下面這幾本書的筆記本在兩台電腦上都被修改過。已保留較新的版本，另一份放在筆記本最後的子頁面「衝突副本」，請打開確認後自行保留需要的內容：<br><br>${conflicts.map(x => '・' + esc(x)).join('<br>')}`
    });
    if (st.waiting.size) toast(`${st.waiting.size} 本書的 PDF 還沒上傳完成（例如「${[...st.waiting][0]}」），請等另一台電腦同步完成後再按一次同步`, 7000);
    return true;
  } catch (e) {
    console.error(e); t.close();
    if (opts.exit) throw e;
    toast(`${opts.auto ? '自動同步沒有完成' : '同步失敗'}：${e?.message || e}${opts.auto ? '（之後可以按右上角「同步」再試）' : ''}`, 7000);
    return false;
  } finally {
    sync.busy = false; $('#syncBtn').classList.remove('busy'); syncUpdateBtn();
  }
}

/* ---------- 自動同步：開啟程式時、關閉程式前 ---------- */
const syncWaitIdle = async () => { while (sync.busy) await new Promise(r => setTimeout(r, 200)); };

// 開啟程式：書櫃載入完成後同步一次
appReady.then(async () => {
  await syncUpdateBtn();
  if (webHost?.result.error && !webHost.result.silent) toast('沒有完成連結：' + webHost.result.error, 7000);
  if (sync.linked) syncNow({ auto: !webHost?.result.returned || webHost.result.silent || !!webHost.result.error }); // 登入失敗回來不能當成手動同步，否則會一直轉去登入。清「最近刪除」在同步合併完成後做
  else if (await purgeTrash().catch(() => 0)) await loadShelf();
});

// 網頁版沒有「關閉程式前」可以等（iPad 會直接中斷），改成看完一本書回到書櫃、或切回程式時同步
function syncAfterReading() {
  if (webHost && sync.linked) setTimeout(async () => { await syncWaitIdle(); // 看書途中的上傳還沒結束就等它
    syncUpdateBtn(); syncNow({ auto: true }); }, 600); // 登入到期時 syncNow 會提醒
}
// 網頁版看書途中：每 2 分鐘、以及切到別的畫面時，把修改上傳。只上傳不合併，所以不會動到正在看的書；失敗就等下一輪
async function syncWhileReading() {
  if (!R.open || !R.book || !sync.linked || sync.busy) return;
  if (!webHost.hasToken()) { // 看書時不能跳去登入，只提醒一次
    if (!sync.toldExpired) { sync.toldExpired = true; toast('Google 登入已到期，接下來的修改先存在這台裝置。回到書櫃時會再同步', 6000); }
    return;
  }
  sync.toldExpired = false; sync.busy = true;
  try {
    NB.flush(); await saveMetaNow();
    const me = { id: await webHost.DeviceId(), name: await webHost.DeviceName() };
    if (syncContentSig(await syncBuildSnapshot(me)) === sync.sent) return; // 沒有新的修改
    await syncUploadMine(await syncStore(), me, () => { });
  } catch (e) { console.warn('看書途中的上傳沒有完成', e); }
  finally { sync.busy = false; }
}
if (webHost) setInterval(() => { if (document.visibilityState === 'visible') syncWhileReading(); }, 120000);
if (webHost) document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') syncWhileReading();
  if (document.visibilityState === 'visible' && !R.open && Date.now() - prefs.get('syncAt', 0) > 600000) syncAfterReading();
});

// 關閉程式前：由 靜讀書房.exe 呼叫。回傳 true 表示要先同步，同步完成後通知主程式關閉
function syncOnExit() {
  if (!sync.linked || sync.exiting) return false;
  sync.exiting = true;
  const quit = () => { try { window.chrome.webview.postMessage('quit'); } catch { } };
  const m = $('#modal');
  m.innerHTML = `<div class="dlg" role="dialog"><h3>正在同步到 Google 雲端硬碟</h3><div class="dlg-body">
      <p style="margin:0 0 8px" id="exitMsg">同步中…</p>
      <p style="margin:0;color:var(--ink-3);font-size:13px">完成後會自動關閉。沒有網路或不想等，可以直接關閉，下次開啟時會再同步。</p></div>
    <div class="dlg-act"><button class="btn" id="exitNow">不等了，直接關閉</button></div></div>`;
  m.hidden = false;
  m.onclick = e => { if (e.target.closest('#exitNow')) quit(); };
  const progress = { set: s => { const p = $('#exitMsg'); if (p) p.textContent = s; }, close() { } };
  (async () => {
    try {
      if (R.open) closeReader(); // 先存好正在閱讀的書與筆記
      await syncWaitIdle();      // 自動同步還在跑就等它完成
      await syncNow({ exit: true, progress });
      quit();
    } catch (e) {
      progress.set('同步沒有完成：' + (e?.message || e) + '。下次開啟時會再同步。');
      setTimeout(quit, 2500);
    }
  })();
  return true;
}

/* ---------- 連結 Google 雲端硬碟 ---------- */
async function syncConnect() {
  const h = syncHost(); if (!h) return;
  let google = false;
  try { google = await h.GoogleAvailable(); } catch { }
  if (webHost?.needsInstall()) { // 主畫面的 App 和 Safari 的資料是分開的，在 Safari 連結沒有用
    await modal({
      title: '請先加到主畫面', cancel: '關閉', ok: '知道了',
      html: '<p style="margin:0 0 10px">1. 按 Safari 的「分享」按鈕<br>2. 選「加入主畫面」<br>3. 從主畫面開啟「靜讀書房」，再按「同步」登入</p><p style="margin:0;color:var(--ink-3);font-size:13px">主畫面的靜讀書房和 Safari 裡的資料是分開存放的，請固定從主畫面開啟。</p>'
    });
    return;
  }
  if (!google && webHost) { toast('這個版本還沒有設定 Google 登入', 5000); return; }
  if (!google) { syncConnectLocal(); return; } // 這個版本沒有設定 Google 登入
  const ok = await modal({
    title: '跨裝置同步',
    html: `<p style="margin:0 0 10px">連結你的 <b>Google 雲端硬碟</b>後，每台裝置按「同步」就能共用書、註記、書籤與筆記本。</p>
      <p style="margin:0 0 12px;color:var(--ink-3);font-size:13px">・資料存在你自己的 Google 雲端硬碟「靜讀書房同步」資料夾<br>・靜讀書房只能存取它自己建立的檔案，看不到你雲端硬碟裡的其他東西<br>・兩台裝置都改了同一本筆記本時，不會遺失內容，另一份會變成「衝突副本」子頁面</p>
      ${webHost ? '' : '<button type="button" class="linkish" id="syncLocalLink">進階：改用本機或 NAS 同步資料夾</button>'}`,
    ok: '連結 Google 雲端硬碟'
  });
  if (ok) { syncGoogleLogin(); return; }
  if (sync.wantLocal) { sync.wantLocal = false; syncConnectLocal(); }
}
// 「進階」連結：關掉對話框，改走本機資料夾
document.addEventListener('click', e => {
  if (e.target.id !== 'syncLocalLink') return;
  sync.wantLocal = true; $('#modal [data-a="0"]')?.click();
});

// 開啟瀏覽器登入，等使用者按「允許」
async function syncGoogleLogin() {
  if (webHost) { webHost.login(); return; }
  const h = syncHost();
  try { await h.GoogleLoginStart(); } catch (e) { toast('無法開始登入：' + (e?.message || e), 6000); return; }
  const m = $('#modal');
  m.innerHTML = `<div class="dlg" role="dialog"><h3>請在瀏覽器登入 Google</h3><div class="dlg-body">
      <p style="margin:0 0 10px">已開啟瀏覽器。請登入你的 Google 帳號，並按「允許」。</p>
      <p style="margin:0;color:var(--ink-3);font-size:13px">完成後會自動回到這裡。如果瀏覽器沒有出現，請按「重新開啟」。</p></div>
    <div class="dlg-act"><button class="btn" data-g="cancel">取消</button><button class="btn" data-g="again">重新開啟</button></div></div>`;
  m.hidden = false;
  let stop = false;
  m.onclick = async e => {
    const b = e.target.closest('[data-g]'); if (!b) return;
    if (b.dataset.g === 'again') { try { await h.GoogleLoginStart(); } catch { } return; }
    stop = true; await h.GoogleLoginCancel(); m.hidden = true; m.onclick = null;
  };
  while (!stop) {
    await new Promise(r => setTimeout(r, 800));
    if (stop) return;
    const s = await h.GoogleLoginStatus();
    if (s === 'pending') continue;
    m.hidden = true; m.onclick = null; stop = true;
    if (s === 'ok') {
      try { await h.Disconnect(); } catch { } // 改用 Google 後不再用本機資料夾
      syncUpdateBtn();
      toast(`已連結 Google 雲端硬碟（${await h.GoogleAccount()}）`, 3000);
      syncNow();
    } else if (s.startsWith('error:')) toast('沒有完成連結：' + s.slice(6), 7000);
  }
}

/* ---------- 進階：本機或 NAS 同步資料夾 ---------- */
async function syncConnectLocal() {
  const h = syncHost(); if (!h) return;
  const ok = await modal({
    title: '使用本機同步資料夾（進階）',
    html: `<p style="margin:0 0 10px">適合公司 NAS 等多台電腦都能存取的共用資料夾。每台電腦都選同一個資料夾，按「同步」就能共用書與筆記。</p>
      <p style="margin:0;color:var(--ink-3);font-size:13px">・選到不是空的資料夾時，會在裡面建立「靜讀書房同步」<br>・如果已經連結 Google 雲端硬碟，會改成使用這個資料夾</p>`,
    ok: '選擇資料夾'
  });
  if (!ok) return;
  let dir = '';
  try { dir = await h.PickFolder(); } catch (e) { toast('無法使用這個資料夾：' + (e?.message || e), 6000); return; }
  if (!dir) return;
  try { if (await h.GoogleAccount()) await h.GoogleDisconnect(); } catch { }
  syncUpdateBtn();
  toast(`已連結同步資料夾：${dir}`, 3000);
  syncNow();
}

async function syncMenu(btn) {
  const h = syncHost(); if (!h) return;
  let account = '', dir = '';
  try { account = await h.GoogleAvailable() ? await h.GoogleAccount() : ''; } catch { }
  try { if (!account) dir = await h.Folder(); } catch { }
  if (!account && !dir) { syncConnect(); return; }
  if (webHost && !webHost.hasToken()) { syncNow(); return; } // 登入到期：按一下就重新登入並同步
  const at = prefs.get('syncAt', 0);
  const last = at ? '上次同步：' + relTime(at) : '還沒有同步過';
  openMenu(btn, [
    { note: account ? `已連結 Google 雲端硬碟\n${account}\n${last}` : `同步資料夾：${dir}\n${last}` },
    { icon: 'cloud', label: '立即同步', run: syncNow },
    { sep: true },
    ...(dir ? [{ icon: 'folder', label: '更換同步資料夾…', run: syncConnectLocal }] : []),
    { icon: 'x', label: '中斷連結', run: async () => {
      const yes = await modal({
        title: '中斷同步連結？',
        html: webHost
          ? '這台裝置之後不會再同步。書與筆記都還在這台裝置上，雲端硬碟裡的檔案與其他電腦的同步都不受影響，之後可以再重新連結。'
          : account
          ? '這台電腦之後不會再同步，也會撤銷靜讀書房對你 Google 雲端硬碟的存取權。書與筆記都還在這台電腦上，雲端硬碟裡的檔案也不會被刪除，之後可以再重新連結。'
          : '這台電腦之後不會再同步。書與筆記都還在這台電腦上，同步資料夾裡的檔案也不會被刪除，之後可以再重新連結。',
        ok: '中斷連結'
      });
      if (!yes) return;
      if (account) await h.GoogleDisconnect(); else await h.Disconnect();
      syncUpdateBtn(); toast('已中斷同步連結');
    } }
  ]);
}

async function syncUpdateBtn() {
  const btn = $('#syncBtn'), h = syncHost();
  if (!btn) return;
  let linked = false;
  try {
    if (!h) { sync.linked = false; btn.hidden = true; return; }
    linked = !!((await h.GoogleAvailable() && await h.GoogleAccount()) || await h.Folder());
  } catch { sync.linked = false; btn.hidden = true; return; } // 不是用 靜讀書房.exe 開啟時沒有同步功能
  sync.linked = linked;
  btn.hidden = false;
  btn.classList.toggle('linked', linked);
  btn.classList.toggle('need', !!webHost && linked && !webHost.hasToken()); // 橘點：要按一下才會同步
  const at = prefs.get('syncAt', 0);
  btn.title = linked ? `跨裝置同步（${at ? '上次同步：' + relTime(at) : '還沒有同步過'}）` : '跨裝置同步：連結 Google 雲端硬碟';
}

$('#syncBtn').onclick = e => syncMenu(e.currentTarget);
syncUpdateBtn();
