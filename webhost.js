'use strict';
/* =====================================================================
   靜讀書房 — 網頁版（平板）的同步主機
   電腦版的登入、權杖與裝置資訊由 靜讀書房.exe 提供（chrome.webview.hostObjects.qrsync）；
   在一般瀏覽器裡沒有 exe，由這個檔案提供同名的函式，sync.js 兩邊共用。

   登入方式：整頁轉到 Google 登入頁，允許後轉回來，權杖放在網址的 # 後面。
   （不用彈出視窗：從 iPad 主畫面開啟的網頁程式裡，彈出視窗不可靠）
   網頁版拿不到長期憑證，權杖約一小時到期。到期後自動同步會先在背景重新登入（silent：轉到 Google 再馬上轉回來，
   不顯示任何畫面）；Google 要求使用者親自操作時才改成提醒，由使用者按「同步」。
   ===================================================================== */
const webHost = (() => {
  if (window.chrome?.webview || !/^https?:$/.test(location.protocol)) return null; // 電腦版不使用

  const SCOPE = 'https://www.googleapis.com/auth/drive.file';
  const clientId = window.QR_WEB_CLIENT_ID || '';
  const KEY = 'qr.web.';
  const get = k => { try { return JSON.parse(localStorage.getItem(KEY + k)); } catch { return null; } };
  const set = (k, v) => { if (v == null) localStorage.removeItem(KEY + k); else localStorage.setItem(KEY + k, JSON.stringify(v)); };
  const random = n => [...crypto.getRandomValues(new Uint8Array(n))].map(b => b.toString(16).padStart(2, '0')).join('');

  // 從 Google 登入頁轉回來：取出網址裡的權杖並立刻從網址列清掉
  const result = { returned: false, silent: false, error: '' };
  const back = new URLSearchParams(location.hash.slice(1));
  if (back.has('state') && (back.has('access_token') || back.has('error'))) {
    history.replaceState(null, '', location.pathname + location.search);
    const expected = get('state'); set('state', null);
    result.returned = true; result.silent = !!expected?.silent;
    if (!expected || back.get('state') !== expected.value) result.error = '登入回應不符，請再試一次';
    else if (back.has('error')) result.error = back.get('error') === 'access_denied' ? '沒有按「允許」' : back.get('error');
    else if (!(back.get('scope') || '').split(' ').includes(SCOPE)) result.error = '沒有勾選雲端硬碟的存取權限';
    else { set('noSilent', null); set('token', { value: back.get('access_token'), until: Date.now() + (+back.get('expires_in') - 120) * 1000 }); }
    if (result.error && result.silent) set('noSilent', true); // 自動登入行不通：不再自動嘗試，直到使用者自己登入成功
  }

  const validToken = () => { const t = get('token'); return t && t.until > Date.now() ? t.value : ''; };
  const needLogin = () => Object.assign(new Error('Google 登入已到期，請再按一次「同步」'), { needLogin: true });

  // 剛登入：查出帳號，之後顯示用，重新登入時也不必再選一次帳號
  const accountReady = (async () => {
    if (!result.returned || result.error) return;
    try {
      const r = await fetch('https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)', { headers: { Authorization: 'Bearer ' + validToken() } });
      if (!r.ok) throw new Error('Google 回應 ' + r.status);
      set('account', (await r.json()).user.emailAddress);
    } catch (e) { result.error = '無法確認 Google 帳號：' + (e?.message || e); set('token', null); }
  })();

  return {
    result, accountReady,
    hasToken: () => !!validToken(),
    needsInstall: () => navigator.standalone === false && navigator.maxTouchPoints > 1, // iPad 的 Safari，還沒從主畫面開啟

    // 可不可以自動重新登入：之前登入過、上次沒有失敗、而且連得到 Google（沒有網路時轉過去會卡在錯誤畫面）
    async canSilent() {
      if (!get('account') || get('noSilent') || (result.returned && result.silent) || !navigator.onLine) return false;
      try { await fetch('https://accounts.google.com/generate_204', { mode: 'no-cors', cache: 'no-store', signal: AbortSignal.timeout(4000) }); return true; } catch { return false; }
    },
    login(silent = false) {
      const state = random(16); set('state', { value: state, silent });
      const account = get('account');
      location.href = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
        client_id: clientId, redirect_uri: location.origin + location.pathname, response_type: 'token', scope: SCOPE, state,
        ...(account ? { login_hint: account } : { prompt: 'select_account' }), ...(silent ? { prompt: 'none' } : {})
      });
    },
    // ---- 以下與 靜讀書房.exe 的 SyncHost 同名 ----
    async GoogleAvailable() { return !!clientId; },
    async GoogleAccount() { await accountReady; return get('account') || ''; },
    async GoogleToken() { const t = validToken(); if (!t) throw needLogin(); return t; },
    async GoogleTokenRefresh() { set('token', null); throw needLogin(); }, // Google 不再接受這個權杖
    // 只忘掉這台的登入。不向 Google 撤銷授權：撤銷會連同一帳號的電腦版一起失效
    async GoogleDisconnect() { set('token', null); set('account', null); },
    async Folder() { return ''; },
    async Disconnect() { },
    async DeviceId() { let id = get('device'); if (!id) set('device', id = random(6)); return id; },
    async DeviceName() {
      const ua = navigator.userAgent;
      if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'iPad'; // iPadOS 會自稱 Mac
      if (/iPhone/.test(ua)) return 'iPhone';
      return /Android/.test(ua) ? 'Android' : '瀏覽器';
    }
  };
})();
