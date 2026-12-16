'use strict';

(() => {
  const { CosClient, LocalDemoClient, encodePairingCode, decodePairingCode } = window.GoatCloud;

  const CFG_KEY = 'goat_cloud_cfg_v1';
  const DEV_KEY = 'goat_cloud_device_v1';
  const READ_KEY = 'goat_cloud_read_v1';
  const DL_KEY = 'goat_cloud_dl_v1';
  const THEME_KEY = 'goat_cloud_theme_v1';
  const CACHE_PREFIX = 'goat_cloud_cache_v1_';
  const WEB_BASE = 'https://lesliecyx17-ship-it.github.io/transfer-goat/';

  const IMG_RE = /^image\/(jpeg|png|gif|webp|avif|bmp|svg\+xml)$/i;
  const THUMB_RE = /^image\/(jpeg|png|webp|avif|bmp)$/i;
  const VID_RE = /^video\//i;
  const AUD_RE = /^audio\/|\.(mp3|wav|m4a|aac|ogg|flac)$/i;
  const PDF_RE = /^application\/pdf$|\.pdf$/i;
  const TXT_RE = /^(text\/|application\/(json|xml|javascript))|\.(txt|md|markdown|json|js|ts|jsx|tsx|py|java|c|cpp|h|hpp|cs|go|rs|sh|bat|ps1|css|html|xml|yaml|yml|toml|ini|csv|log|sql)$/i;
  const COLOR = {
    PDF: '#d64c4c', DOC: '#4a74d8', DOCX: '#4a74d8', XLS: '#299c72', XLSX: '#299c72',
    PPT: '#d97757', PPTX: '#d97757', ZIP: '#c97c24', RAR: '#c97c24', '7Z': '#c97c24',
    DMG: '#8657d6', APK: '#299c72', EXE: '#4a74d8', MOV: '#8657d6', MP4: '#8657d6',
    TXT: '#7c776e', MD: '#7c776e', JSON: '#299c72', JPG: '#299c72', PNG: '#299c72', WEBP: '#299c72'
  };

  /* ============================== State ============================== */
  const S = {
    cfg: null,
    client: null,
    device: null,
    devices: [],
    threads: new Map(),
    messages: new Map(),
    etagMap: new Map(),
    fileObjects: [],
    activeId: null,
    filter: 'all',
    query: '',
    uploads: [],
    syncing: false,
    lastSyncAt: 0,
    readMap: loadJson(READ_KEY, {}),
    dlMap: loadJson(DL_KEY, {}),
    dlLive: new Map(),
    deferredPrompt: null,
    ghostMode: false,
    ghostMsgs: new Map(),
    ghostEtagMap: new Map(),
    selectMode: false,
    selectedIds: new Set(),
    mobileTab: 'home',
    deckIndex: 0,
    folderView: null
  };
  const GHOST_TTL = 15 * 60 * 1000; // 15 minutes auto-purge

  const $ = (sel) => document.querySelector(sel);
  const pad = (n) => String(n).padStart(2, '0');
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  function loadJson(key, fallback) {
    try { const raw = localStorage.getItem(key); return raw ? JSON.parse(raw) : fallback; }
    catch { return fallback; }
  }
  function saveJson(key, val) {
    try { localStorage.setItem(key, JSON.stringify(val)); } catch {}
  }

  function randId(len = 8) {
    const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
    const arr = new Uint8Array(len);
    crypto.getRandomValues(arr);
    let out = '';
    for (let i = 0; i < len; i++) out += chars[arr[i] % chars.length];
    return out;
  }

  function fmtSize(b) {
    b = Number(b) || 0;
    if (b >= 1e9) return (b / 1e9).toFixed(b >= 1e10 ? 1 : 2) + ' GB';
    if (b >= 1e6) return (b / 1e6).toFixed(b >= 1e7 ? 1 : 2) + ' MB';
    if (b >= 1e3) return Math.round(b / 1e3) + ' KB';
    return b + ' B';
  }
  function fmtClock(ts) { const d = new Date(ts); return pad(d.getHours()) + ':' + pad(d.getMinutes()); }
  function fmtRailTime(ts) {
    if (!ts) return '';
    const d = new Date(ts), now = new Date();
    if (d.toDateString() === now.toDateString()) return fmtClock(ts);
    const y = new Date(Date.now() - 864e5);
    if (d.toDateString() === y.toDateString()) return '昨天';
    return pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }
  function fmtDay(ts) {
    const d = new Date(ts), now = new Date(), y = new Date(Date.now() - 864e5);
    if (d.toDateString() === now.toDateString()) return '今天';
    if (d.toDateString() === y.toDateString()) return '昨天';
    return (d.getFullYear() === now.getFullYear() ? '' : d.getFullYear() + '年') + (d.getMonth() + 1) + '月' + d.getDate() + '日';
  }
  function fmtSpeed(bytes, ms) { return ms < 300 ? '' : fmtSize(bytes / (ms / 1000)) + '/s'; }
  function extOf(name) {
    const parts = String(name || '').split('.');
    return (parts.length > 1 ? parts.pop() : 'FILE').slice(0, 4).toUpperCase();
  }

  function detectDeviceDefaults() {
    const ua = navigator.userAgent || '';
    let kind = 'desktop', name = '电脑';
    if (/iPad|Tablet/i.test(ua)) { kind = 'tablet'; name = 'iPad / 平板'; }
    else if (/iPhone/i.test(ua)) { kind = 'phone'; name = 'iPhone'; }
    else if (/Android/i.test(ua)) { kind = 'phone'; name = 'Android 手机'; }
    else if (/Macintosh/i.test(ua)) { kind = 'desktop'; name = 'Mac 电脑'; }
    else if (/Windows/i.test(ua)) { kind = 'desktop'; name = 'Windows 电脑'; }
    return { kind, name };
  }

  function ensureDevice(customName) {
    let dev = loadJson(DEV_KEY, null);
    const def = detectDeviceDefaults();
    if (!dev || !dev.id) {
      dev = { id: 'd_' + randId(10), name: customName || def.name, kind: def.kind, lastSeen: Date.now() };
    } else if (customName && customName.trim()) {
      dev.name = customName.trim();
    }
    dev.lastSeen = Date.now();
    saveJson(DEV_KEY, dev);
    S.device = dev;
    return dev;
  }

  /* ============================== Theme ============================== */
  if (window.GoatDesktop) document.body.classList.add('desktop-app');
  {
    const splash = $('#arcSplash');
    if (splash) {
      setTimeout(() => {
        splash.classList.add('leave');
        setTimeout(() => splash.remove(), 440);
      }, 780);
    }
  }
  function applyTheme(t) {
    const mode = t === 'dark' ? 'dark' : 'light';
    document.documentElement.dataset.theme = mode;
    const meta = $('#metaTheme');
    if (meta) meta.content = mode === 'dark' ? '#161513' : '#F7F5F0';
    if (window.GoatNative && typeof window.GoatNative.setTheme === 'function') {
      try { window.GoatNative.setTheme(mode); } catch {}
    }
    if (window.GoatDesktop && typeof window.GoatDesktop.setTheme === 'function') {
      try { window.GoatDesktop.setTheme(mode); } catch {}
    }
    try { localStorage.setItem(THEME_KEY, mode); } catch {}
    document.querySelectorAll('#themeSeg .tseg, #spThemeSeg .tseg').forEach(b => b.classList.toggle('on', b.dataset.t === mode));
  }
  applyTheme(localStorage.getItem(THEME_KEY) || 'light');
  document.querySelectorAll('#themeSeg .tseg, #spThemeSeg .tseg').forEach(b => b.onclick = () => applyTheme(b.dataset.t));

  /* ============================== Greeting ============================== */
  function greetingText() {
    const d = new Date();
    const h = d.getHours();
    const days = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    const part = h < 6 ? '夜深了' : h < 11 ? '早上好' : h < 14 ? '中午好' : h < 18 ? '下午好' : '晚上好';
    return `${days[d.getDay()]}${part}`;
  }

  /* ============================== In-app Text Prompt (Electron has no window.prompt) ============================== */
  function askText(title, initial = '', placeholder = '') {
    return new Promise((resolve) => {
      const ov = $('#textPromptModal');
      const inp = $('#tpInput');
      $('#tpTitle').textContent = title;
      inp.value = initial;
      inp.placeholder = placeholder;
      ov.hidden = false;
      setTimeout(() => { inp.focus(); inp.select(); }, 30);
      const done = (val) => {
        ov.hidden = true;
        $('#tpOk').onclick = null;
        $('#tpCancel').onclick = null;
        inp.onkeydown = null;
        ov.onclick = null;
        resolve(val);
      };
      $('#tpOk').onclick = () => done(inp.value);
      $('#tpCancel').onclick = () => done(null);
      ov.onclick = (e) => { if (e.target === ov) done(null); };
      inp.onkeydown = (e) => {
        if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); done(inp.value); }
        else if (e.key === 'Escape') { e.preventDefault(); done(null); }
      };
    });
  }

  /* ============================== Toast ============================== */
  let toastTimer = null;
  function toast(msg) {
    const el = $('#toast');
    el.textContent = msg;
    el.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('on'), 2300);
  }

  function linkify(text) {
    const safe = esc(text || '');
    return safe.replace(/(https?:\/\/[^\s<>"']+)/g, (url) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`);
  }

  async function copyText(str, okMsg = '已复制') {
    try {
      await navigator.clipboard.writeText(str);
      toast(okMsg);
    } catch {
      const tmp = document.createElement('textarea');
      tmp.value = str;
      tmp.style.position = 'fixed';
      tmp.style.opacity = '0';
      document.body.appendChild(tmp);
      tmp.select();
      document.execCommand('copy');
      tmp.remove();
      toast(okMsg);
    }
  }

  /* ============================== Mobile Drawer & Edge Swipe ============================== */
  function setDrawer(open) {
    const rail = $('#rail');
    rail.style.transition = '';
    rail.style.transform = '';
    document.body.classList.toggle('drawer-open', !!open);
  }

  function toggleAside(open) {
    $('#aside').classList.toggle('open', !!open);
    $('#asideMask').hidden = !open;
  }

  $('#btnMenu').onclick = () => setDrawer(true);
  $('#btnMobileBack').onclick = () => goNewHome();
  $('#pdAvatarBtn').onclick = () => {
    if (window.matchMedia('(max-width:1023px)').matches) setMobileTab('space');
    else toggleAside(true);
  };
  $('#drawerMask').onclick = () => setDrawer(false);
  $('#btnSettings').onclick = () => { setDrawer(false); toggleAside(true); };
  $('#btnTopInfo').onclick = () => toggleAside(true);
  $('#btnHeroStatus').onclick = () => toggleAside(true);
  $('#btnCloseAside').onclick = () => toggleAside(false);
  $('#asideMask').onclick = () => toggleAside(false);
  $('#btnSpSwitch').onclick = () => showSetup('');
  $('#btnSpPair').onclick = () => openPairModal();
  if (window.GoatDesktop && typeof window.GoatDesktop.getDownloadDir === 'function') {
    $('#desktopDlSec').hidden = false;
    $('#btnRailDlDir').hidden = false;
    const refreshDlDir = async () => {
      try {
        const dir = await window.GoatDesktop.getDownloadDir();
        $('#desktopDlPath').textContent = dir;
        $('#btnRailDlDir').title = '打开下载目录：' + dir;
      } catch {}
    };
    refreshDlDir();
    $('#btnPickDlDir').onclick = async () => {
      try {
        const next = await window.GoatDesktop.pickDownloadDir();
        if (next) {
          $('#desktopDlPath').textContent = next;
          $('#btnRailDlDir').title = '打开下载目录：' + next;
          toast('下载目录已更新');
        }
      } catch (err) {
        toast('设置失败：' + (err.message || err));
      }
    };
    const openDlDir = () => {
      try { window.GoatDesktop.openDownloadDir(); } catch {}
    };
    $('#btnOpenDlDir').onclick = openDlDir;
    $('#btnRailDlDir').onclick = openDlDir;
  }
  document.querySelectorAll('#mobileTabCapsule .pd-tab-item').forEach(btn => {
    btn.onclick = () => setMobileTab(btn.dataset.mtab);
  });
  $('#recSearchIn').oninput = () => renderMobileRecords();

  // Touch swipe gesture: swipe RIGHT from anywhere in the content (not just the screen edge,
  // which Android reserves for the system back gesture) to open the drawer.
  {
    let tracking = false;
    let mode = null; // 'open' | 'close'
    let startX = 0, startY = 0, lastX = 0, locked = false;
    const rail = $('#rail');
    const isMob = () => window.matchMedia('(max-width:1023px)').matches;
    const NO_SWIPE = 'textarea, input, select, video, audio, .composer-pill, .select-bar, .pd-tab-capsule, .pv-body, .lb-body';

    document.addEventListener('touchstart', (e) => {
      if (!isMob() || $('#app').hidden || e.touches.length !== 1) return;
      if (!$('#pairModal').hidden || !$('#scanModal').hidden || !$('#lightbox').hidden || !$('#previewModal').hidden
        || !$('#folderModal').hidden || !$('#shareTargetModal').hidden || !$('#threadMenu').hidden || $('#aside').classList.contains('open') || S.selectMode) return;
      const t = e.touches[0];
      const open = document.body.classList.contains('drawer-open');
      if (!open) {
        if (e.target.closest && e.target.closest(NO_SWIPE)) return;
        tracking = true; mode = 'open'; startX = lastX = t.clientX; startY = t.clientY; locked = false;
      } else {
        tracking = true; mode = 'close'; startX = lastX = t.clientX; startY = t.clientY; locked = false;
      }
    }, { passive: true });

    document.addEventListener('touchmove', (e) => {
      if (!tracking) return;
      const t = e.touches[0];
      const dx = t.clientX - startX;
      const dy = t.clientY - startY;
      if (!locked) {
        if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) { tracking = false; return; }
        if (mode === 'open' && dx < -10) { tracking = false; return; }
        if (Math.abs(dx) > 14 && Math.abs(dx) > Math.abs(dy) * 1.6) {
          locked = true;
          rail.style.transition = 'none';
        } else return;
      }
      lastX = t.clientX;
      const w = rail.offsetWidth || 300;
      let tx;
      if (mode === 'open') tx = Math.min(0, Math.max(-w, -w + dx));
      else tx = Math.min(0, Math.max(-w, dx));
      rail.style.transform = `translateX(${tx}px)`;
    }, { passive: true });

    const endSwipe = () => {
      if (!tracking) return;
      const wasLocked = locked;
      const dx = lastX - startX;
      const w = rail.offsetWidth || 300;
      tracking = false; locked = false;
      if (!wasLocked) return;
      if (mode === 'open') setDrawer(dx > w * 0.25);
      else setDrawer(!(dx < -w * 0.22));
    };
    document.addEventListener('touchend', endSwipe, { passive: true });
    document.addEventListener('touchcancel', endSwipe, { passive: true });
  }

  /* ============================== Thumbnail Generator ============================== */
  function makeThumbnail(file, maxSide = 640, quality = 0.78) {
    return new Promise((resolve) => {
      if (!THUMB_RE.test(file.type || '')) return resolve(null);
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        try {
          let w = img.naturalWidth || img.width;
          let h = img.naturalHeight || img.height;
          if (!w || !h) { URL.revokeObjectURL(url); return resolve(null); }
          const scale = Math.min(1, maxSide / Math.max(w, h));
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(w * scale));
          canvas.height = Math.max(1, Math.round(h * scale));
          canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
          canvas.toBlob((blob) => {
            URL.revokeObjectURL(url);
            if (!blob || blob.size >= file.size * 0.92) return resolve(null);
            resolve({ blob, width: w, height: h });
          }, 'image/jpeg', quality);
        } catch {
          URL.revokeObjectURL(url);
          resolve(null);
        }
      };
      img.onerror = () => { URL.revokeObjectURL(url); resolve(null); };
      img.src = url;
    });
  }

  /* ============================== Local Cache ============================== */
  function cacheKey() {
    if (!S.cfg) return null;
    return CACHE_PREFIX + (S.cfg.mode === 'demo' ? 'demo' : `${S.cfg.bucket}_${S.cfg.region}`);
  }
  function saveLocalCache() {
    const ck = cacheKey();
    if (!ck) return;
    try {
      const threads = [...S.threads.values()];
      const msgs = {};
      for (const [tid, mMap] of S.messages.entries()) msgs[tid] = [...mMap.values()].slice(-200);
      localStorage.setItem(ck, JSON.stringify({ threads, msgs, devices: S.devices }));
    } catch {}
  }
  function loadLocalCache() {
    const ck = cacheKey();
    if (!ck) return;
    const data = loadJson(ck, null);
    if (!data) return;
    S.threads.clear();
    S.messages.clear();
    for (const t of (data.threads || [])) S.threads.set(t.id, t);
    for (const [tid, arr] of Object.entries(data.msgs || {})) {
      const m = new Map();
      for (const msg of arr) m.set(msg.id, msg);
      S.messages.set(tid, m);
    }
    S.devices = data.devices || [];
  }

  /* ============================== Direct QR Payload Helpers ============================== */
  function encodeDirectQrUrl(cfg) {
    const compact = { b: cfg.bucket, r: cfg.region, i: cfg.secretId, k: cfg.secretKey };
    if (cfg.prefix && cfg.prefix !== 'goat/') compact.p = cfg.prefix;
    const bytes = new TextEncoder().encode(JSON.stringify(compact));
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    const b64 = btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    return `${WEB_BASE}#q=${b64}`;
  }

  function tryDecodeDirectPayload(raw) {
    let s = String(raw || '').trim();
    const idx = s.indexOf('#q=');
    if (idx !== -1) s = s.slice(idx + 3).trim();
    else if (s.startsWith('GOAT0:')) s = s.slice(6).trim();
    else return null;
    if (!s || s.startsWith('GOAT1:')) return null;
    const padStr = s.length % 4 ? '='.repeat(4 - (s.length % 4)) : '';
    const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + padStr);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const obj = JSON.parse(new TextDecoder().decode(bytes));
    if (!obj || !obj.b || !obj.r || !obj.i || !obj.k) return null;
    return { mode: 'cos', bucket: obj.b, region: obj.r, secretId: obj.i, secretKey: obj.k, prefix: obj.p || 'goat/' };
  }

  async function connectFromScannedOrPasted(rawText, passphrase, deviceName) {
    const raw = String(rawText || '').trim();
    if (!raw) throw new Error('请输入或扫描配对码');
    let cfg = null;
    try { cfg = tryDecodeDirectPayload(raw); } catch {}
    if (!cfg) {
      if (!passphrase) throw new Error('这是一个加密配对码，请输入配对口令');
      const decoded = await decodePairingCode(raw, passphrase);
      cfg = {
        mode: 'cos',
        bucket: decoded.bucket,
        region: decoded.region,
        secretId: decoded.secretId,
        secretKey: decoded.secretKey,
        prefix: decoded.prefix || 'goat/'
      };
    }
    const client = new CosClient(cfg);
    await client.testConnection();
    ensureDevice((deviceName || '').trim());
    saveJson(CFG_KEY, cfg);
    $('#pairCodeIn').value = '';
    $('#pairPassIn').value = '';
    await bootWithConfig(cfg);
    toast('配对成功，已接入云空间');
  }

  /* ============================== Setup Screen ============================== */
  function showSetup(errMsg = '') {
    stopPolling();
    $('#setup').hidden = false;
    $('#app').hidden = true;
    $('#setupErr').textContent = errMsg;
    const def = detectDeviceDefaults();
    const curDev = loadJson(DEV_KEY, null);
    if (!$('#cfgDevice').value) $('#cfgDevice').value = curDev?.name || def.name;
    if (!$('#pairDeviceIn').value) $('#pairDeviceIn').value = curDev?.name || def.name;
    if (S.cfg && S.cfg.mode === 'cos') {
      $('#cfgBucket').value = S.cfg.bucket || '';
      $('#cfgRegion').value = S.cfg.region || 'ap-chongqing';
      $('#cfgSid').value = S.cfg.secretId || '';
      $('#cfgSkey').value = S.cfg.secretKey || '';
    }
  }

  function showApp() {
    $('#setup').hidden = true;
    $('#app').hidden = false;
  }

  $('#setupTabs').querySelectorAll('.tab').forEach(btn => {
    btn.onclick = () => {
      const tab = btn.dataset.tab;
      $('#setupTabs').querySelectorAll('.tab').forEach(b => b.classList.toggle('on', b === btn));
      $('#cosForm').hidden = tab !== 'cos';
      $('#pairForm').hidden = tab !== 'pair';
      $('#demoPane').hidden = tab !== 'demo';
      $('#setupErr').textContent = '';
    };
  });

  $('#cosForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('#btnCosConnect');
    btn.disabled = true;
    btn.textContent = '正在验证 COS 连接…';
    $('#setupErr').textContent = '';
    try {
      const cfg = {
        mode: 'cos',
        bucket: $('#cfgBucket').value.trim(),
        region: $('#cfgRegion').value.trim(),
        secretId: $('#cfgSid').value.trim(),
        secretKey: $('#cfgSkey').value.trim(),
        prefix: 'goat/'
      };
      if (!cfg.bucket.includes('-')) throw new Error('存储桶名格式应为 名称-APPID');
      const client = new CosClient(cfg);
      await client.testConnection();
      ensureDevice($('#cfgDevice').value.trim());
      saveJson(CFG_KEY, cfg);
      await bootWithConfig(cfg);
      toast('已接入腾讯云 COS');
    } catch (err) {
      $('#setupErr').textContent = err.message || '连接失败，请检查配置与 CORS';
    } finally {
      btn.disabled = false;
      btn.textContent = '验证并接入云空间';
    }
  });

  $('#pairForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('#btnPairConnect');
    btn.disabled = true;
    btn.textContent = '正在验证并接入…';
    $('#setupErr').textContent = '';
    try {
      await connectFromScannedOrPasted($('#pairCodeIn').value, $('#pairPassIn').value, $('#pairDeviceIn').value);
    } catch (err) {
      $('#setupErr').textContent = err.message || '配对失败';
    } finally {
      btn.disabled = false;
      btn.textContent = '用配对码接入';
    }
  });

  $('#btnStartDemo').onclick = async () => {
    ensureDevice();
    const cfg = { mode: 'demo' };
    saveJson(CFG_KEY, cfg);
    await bootWithConfig(cfg);
    toast('已进入本地试用');
  };

  /* ============================== Sync Engine ============================== */
  let pollTimer = null;
  let heartbeatTimer = null;

  function stopPolling() {
    clearInterval(pollTimer);
    clearInterval(heartbeatTimer);
    pollTimer = null;
    heartbeatTimer = null;
  }

  function startPolling() {
    stopPolling();
    pollTimer = setInterval(() => {
      if (!document.hidden && S.client) syncAll({ quiet: true });
    }, 5000);
    heartbeatTimer = setInterval(() => {
      if (!document.hidden && S.client) heartbeatDevice();
    }, 60000);
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && S.client) syncAll({ quiet: true });
  });

  async function heartbeatDevice() {
    if (!S.client || !S.device) return;
    S.device.lastSeen = Date.now();
    saveJson(DEV_KEY, S.device);
    try { await S.client.putJson(`devices/${S.device.id}.json`, S.device); } catch {}
  }

  async function syncDevices() {
    if (!S.client) return;
    try {
      const objs = await S.client.list('devices/');
      const devs = [];
      for (const o of objs) {
        if (!o.key.endsWith('.json')) continue;
        const d = await S.client.getJson(o.key).catch(() => null);
        if (d && d.id) devs.push(d);
      }
      devs.sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0));
      S.devices = devs;
    } catch {}
  }

  async function syncFilesStats() {
    if (!S.client) return;
    try { S.fileObjects = await S.client.list('files/'); } catch {}
  }

  async function syncAll({ quiet = false, includeStats = false } = {}) {
    if (!S.client || S.syncing) return;
    S.syncing = true;
    $('#syncDot').className = 'dot sync';
    if (!quiet) $('#btnSync').querySelector('svg').classList.add('spin');

    try {
      const objs = await S.client.list('threads/');
      const metaObjs = [];
      const msgObjs = [];
      const seenThreads = new Set();
      const seenMsgKeys = new Map();

      for (const o of objs) {
        const mMeta = o.key.match(/^threads\/([^/]+)\/meta\.json$/);
        if (mMeta) { seenThreads.add(mMeta[1]); metaObjs.push({ tid: mMeta[1], obj: o }); continue; }
        const mMsg = o.key.match(/^threads\/([^/]+)\/msgs\/([^/]+)\.json$/);
        if (mMsg) {
          msgObjs.push({ tid: mMsg[1], obj: o });
          if (!seenMsgKeys.has(mMsg[1])) seenMsgKeys.set(mMsg[1], new Set());
          seenMsgKeys.get(mMsg[1]).add(o.key);
        }
      }

      for (const tid of [...S.threads.keys()]) {
        if (!seenThreads.has(tid)) {
          S.threads.delete(tid);
          S.messages.delete(tid);
          if (S.activeId === tid) S.activeId = null;
        }
      }

      const metaFetches = metaObjs.filter(({ obj }) => S.etagMap.get(obj.key) !== obj.etag || !S.threads.has(obj.key.split('/')[1]));
      await Promise.all(metaFetches.map(async ({ tid, obj }) => {
        const meta = await S.client.getJson(obj.key).catch(() => null);
        if (meta && meta.id) { S.threads.set(tid, meta); S.etagMap.set(obj.key, obj.etag); }
      }));

      let activeChanged = false;
      for (const [tid, mMap] of S.messages.entries()) {
        if (!seenThreads.has(tid)) continue;
        const alive = seenMsgKeys.get(tid) || new Set();
        for (const [mid, m] of [...mMap.entries()]) {
          const mk = `threads/${tid}/msgs/${String(m.createdAt).padStart(15, '0')}-${mid}.json`;
          if (!alive.has(mk)) {
            mMap.delete(mid);
            S.etagMap.delete(mk);
            S.selectedIds.delete(mid);
            if (tid === S.activeId) activeChanged = true;
          }
        }
      }

      const newMsgObjs = msgObjs.filter(({ obj }) => !S.etagMap.has(obj.key));
      let activeGotNew = false;

      for (let i = 0; i < newMsgObjs.length; i += 8) {
        const batch = newMsgObjs.slice(i, i + 8);
        await Promise.all(batch.map(async ({ tid, obj }) => {
          const msg = await S.client.getJson(obj.key).catch(() => null);
          if (msg && msg.id) {
            if (!S.messages.has(tid)) S.messages.set(tid, new Map());
            S.messages.get(tid).set(msg.id, msg);
            S.etagMap.set(obj.key, obj.etag);
            if (tid === S.activeId) activeGotNew = true;
            if (S.client.mode === 'demo') {
              if (msg.thumbKey) await S.client.resolveBlobUrl(msg.thumbKey);
              if (msg.fileKey) await S.client.resolveBlobUrl(msg.fileKey);
            }
          }
        }));
      }

      if (includeStats || newMsgObjs.length > 0) {
        await Promise.all([syncDevices(), syncFilesStats()]);
      }

      if (S.activeId && S.threads.has(S.activeId)) {
        const t = S.threads.get(S.activeId);
        S.readMap[S.activeId] = Math.max(S.readMap[S.activeId] || 0, t.updatedAt || Date.now());
        saveJson(READ_KEY, S.readMap);
      }

      if (S.ghostMode) {
        await syncGhost({ quiet });
      }

      S.lastSyncAt = Date.now();
      saveLocalCache();
      renderRail();
      renderAside();
      if (activeGotNew || activeChanged || !quiet) {
        renderMain();
        if (activeGotNew) requestAnimationFrame(scrollBottom);
      }
      $('#syncDot').className = 'dot on';
      $('#heroDot').className = 'dot on';
    } catch (err) {
      $('#syncDot').className = 'dot off';
      $('#heroDot').className = 'dot off';
      if (!quiet) toast('同步失败：' + err.message);
    } finally {
      S.syncing = false;
      $('#btnSync').querySelector('svg').classList.remove('spin');
    }
  }

  /* ============================== Demo Seeder ============================== */
  async function seedDemoIfEmpty() {
    const existing = await S.client.list('threads/');
    if (existing.length > 0) return;
    const now = Date.now();
    const t1 = {
      id: 't_demo_1', title: '给 iPad 的设计素材', autoTitle: false, pinned: true, archived: false,
      createdAt: now - 3600000, updatedAt: now - 120000, preview: '直接输入或点 + 发图，自动建新对话', fileCount: 0, totalBytes: 0, msgCount: 1
    };
    const m1 = {
      id: 'm_demo_1', threadId: t1.id, type: 'text',
      text: '右滑屏幕左侧打开对话抽屉，点右下角黑色图标随时开启新对话。',
      deviceId: S.device.id, deviceName: S.device.name, deviceKind: S.device.kind, createdAt: now - 120000
    };
    await S.client.putJson(`threads/${t1.id}/meta.json`, t1);
    await S.client.putJson(`threads/${t1.id}/msgs/${String(m1.createdAt).padStart(15, '0')}-${m1.id}.json`, m1);
  }

  /* ============================== Boot ============================== */
  async function bootWithConfig(cfg) {
    S.cfg = cfg;
    S.threads.clear();
    S.messages.clear();
    S.etagMap.clear();
    S.fileObjects = [];
    S.activeId = null;
    S.uploads = [];

    ensureDevice();
    S.client = cfg.mode === 'demo' ? new LocalDemoClient() : new CosClient(cfg);

    loadLocalCache();
    showApp();
    renderRail();
    renderAside();
    renderMain();

    if (cfg.mode === 'demo') await seedDemoIfEmpty();
    await heartbeatDevice();
    await syncAll({ quiet: false, includeStats: true });
    startPolling();
    await checkSharedInbox();
    await consumeNativeShares();
  }

  /* ============================== Threads ============================== */
  function sortedThreads() {
    let arr = [...S.threads.values()];
    if (S.filter === 'archived') arr = arr.filter(t => t.archived);
    else arr = arr.filter(t => !t.archived);
    if (S.filter === 'pinned') arr = arr.filter(t => t.pinned);
    if (S.filter === 'files') arr = arr.filter(t => (t.fileCount || 0) > 0);
    arr.sort((a, b) => {
      if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1;
      return (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0);
    });
    return arr;
  }

  function threadMessages(tid) {
    const m = S.messages.get(tid);
    if (!m) return [];
    return [...m.values()].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  }

  async function createThread(customTitle) {
    const now = Date.now();
    const id = 't_' + now.toString(36) + '_' + randId(4);
    const meta = {
      id,
      title: customTitle || `新对话 · ${fmtClock(now)}`,
      autoTitle: !customTitle,
      pinned: false,
      archived: false,
      createdAt: now,
      updatedAt: now,
      preview: '空对话',
      fileCount: 0,
      totalBytes: 0,
      msgCount: 0
    };
    S.threads.set(id, meta);
    S.messages.set(id, new Map());
    S.readMap[id] = now;
    saveJson(READ_KEY, S.readMap);
    S.activeId = id;
    renderRail();
    renderMain();
    try {
      await S.client.putJson(`threads/${id}/meta.json`, meta);
      saveLocalCache();
    } catch (err) {
      toast('创建同步失败：' + err.message);
    }
    return meta;
  }

  async function updateThreadMeta(tid, patch) {
    const meta = S.threads.get(tid);
    if (!meta) return;
    Object.assign(meta, patch);
    S.threads.set(tid, meta);
    renderRail();
    renderMain();
    saveLocalCache();
    try { await S.client.putJson(`threads/${tid}/meta.json`, meta); }
    catch (err) { toast('更新失败：' + err.message); }
  }

  async function deleteThread(tid) {
    const meta = S.threads.get(tid);
    if (!meta) return;
    if (!confirm(`确定删除对话「${meta.title}」？\n里面的全部消息和云端文件也会一并清理。`)) return;

    const msgs = threadMessages(tid);
    const keys = [`threads/${tid}/meta.json`];
    for (const m of msgs) {
      keys.push(`threads/${tid}/msgs/${String(m.createdAt).padStart(15, '0')}-${m.id}.json`);
      if (m.fileKey) keys.push(m.fileKey);
      if (m.thumbKey) keys.push(m.thumbKey);
      if (m.type === 'folder' && Array.isArray(m.entries)) {
        for (const en of m.entries) {
          if (en.fileKey) keys.push(en.fileKey);
          if (en.thumbKey) keys.push(en.thumbKey);
        }
      }
    }

    S.threads.delete(tid);
    S.messages.delete(tid);
    if (S.activeId === tid) S.activeId = null;
    renderRail();
    renderMain();

    try {
      await S.client.deleteMany(keys);
      await syncFilesStats();
      saveLocalCache();
      renderAside();
      toast('已删除并清理云端文件');
    } catch (err) {
      toast('部分对象清理失败：' + err.message);
    }
  }

  /* ============================== Multi-Select & Batch Delete Messages ============================== */
  function currentStreamMessages() {
    if (S.ghostMode) return [...S.ghostMsgs.values()].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    if (S.activeId && S.threads.has(S.activeId)) return threadMessages(S.activeId);
    return [];
  }

  function activeFailedUploads() {
    const tid = S.ghostMode ? '__ghost__' : S.activeId;
    if (!tid) return [];
    return S.uploads.filter(u => u.error && u.tid === tid);
  }

  function currentSelectableIds() {
    return [
      ...currentStreamMessages().map(m => m.id),
      ...activeFailedUploads().map(u => 'up:' + u.key)
    ];
  }

  function updateSelectBar() {
    const on = S.selectMode;
    document.body.classList.toggle('select-mode', on);
    $('#composerPill').hidden = on;
    $('#selectBar').hidden = !on;
    if (!on) return;
    const allIds = currentSelectableIds();
    const n = S.selectedIds.size;
    $('#selCount').textContent = `已选 ${n} 条`;
    $('#btnSelAll').textContent = (allIds.length > 0 && n === allIds.length) ? '取消全选' : '全选';
    const delBtn = $('#btnSelDelete');
    delBtn.disabled = n === 0;
    delBtn.querySelector('span').textContent = n > 0 ? `删除 (${n})` : '删除';
  }

  let selectEnteredAt = 0;
  function enterSelectMode(initialMid) {
    if (!currentSelectableIds().length) return;
    S.selectMode = true;
    selectEnteredAt = Date.now();
    S.selectedIds.clear();
    if (initialMid) S.selectedIds.add(initialMid);
    if (navigator.vibrate) try { navigator.vibrate(12); } catch {}
    renderMain();
  }

  function exitSelectMode() {
    if (!S.selectMode) return;
    S.selectMode = false;
    S.selectedIds.clear();
    updateSelectBar();
    document.querySelectorAll('#streamIn .msg.selected').forEach(el => el.classList.remove('selected'));
  }

  function toggleSelectMsg(mid) {
    if (!mid) return;
    if (S.selectedIds.has(mid)) S.selectedIds.delete(mid);
    else S.selectedIds.add(mid);
    const safeMid = (typeof CSS !== 'undefined' && CSS.escape) ? CSS.escape(mid) : mid.replace(/"/g, '\\"');
    const el = document.querySelector(`#streamIn .msg[data-mid="${safeMid}"]`);
    if (el) el.classList.toggle('selected', S.selectedIds.has(mid));
    updateSelectBar();
  }

  async function deleteSelectedMessages() {
    const ids = [...S.selectedIds];
    if (!ids.length) return;
    const inGhost = S.ghostMode;
    const tid = S.activeId;
    const map = inGhost ? S.ghostMsgs : (tid ? S.messages.get(tid) : null);

    const upKeys = new Set(ids.filter(id => id.startsWith('up:')).map(id => id.slice(3)));
    const msgIds = ids.filter(id => !id.startsWith('up:'));

    // Only local failed upload cards selected: remove immediately with no COS call needed
    if (msgIds.length === 0 && upKeys.size > 0) {
      const before = S.uploads.length;
      S.uploads = S.uploads.filter(u => !upKeys.has(u.key));
      const removed = before - S.uploads.length;
      S.selectMode = false;
      S.selectedIds.clear();
      renderMain();
      toast(`已移除 ${removed} 个未发出的文件`);
      return;
    }

    if (!map) return;
    const targets = msgIds.map(id => map.get(id)).filter(Boolean);
    if (!targets.length && !upKeys.size) return;

    const totalCount = targets.length + upKeys.size;
    const fileCnt = targets.reduce((n, m) => n + (m.type === 'folder' ? (m.entries?.length || m.fileCount || 0) : (m.fileKey ? 1 : 0)), 0);
    const tip = fileCnt > 0
      ? `确定删除选中的 ${totalCount} 条消息？\n其中包含 ${fileCnt} 个云端文件，将一并从云端彻底清除。`
      : `确定删除选中的 ${totalCount} 条消息？`;
    if (!confirm(tip)) return;

    if (upKeys.size) {
      S.uploads = S.uploads.filter(u => !upKeys.has(u.key));
    }

    const keys = [];
    for (const m of targets) {
      const msgKey = inGhost
        ? `ephemeral/msgs/${String(m.createdAt).padStart(15, '0')}-${m.id}.json`
        : `threads/${tid}/msgs/${String(m.createdAt).padStart(15, '0')}-${m.id}.json`;
      keys.push(msgKey);
      if (m.fileKey) keys.push(m.fileKey);
      if (m.thumbKey) keys.push(m.thumbKey);
      if (m.type === 'folder' && Array.isArray(m.entries)) {
        for (const en of m.entries) {
          if (en.fileKey) keys.push(en.fileKey);
          if (en.thumbKey) keys.push(en.thumbKey);
          const eid = `${m.id}::${en.path}`;
          if (S.dlMap[eid]) delete S.dlMap[eid];
        }
      }
      map.delete(m.id);
      if (inGhost) S.ghostEtagMap.delete(msgKey);
      else S.etagMap.delete(msgKey);
      if (S.dlMap[m.id]) delete S.dlMap[m.id];
    }
    saveJson(DL_KEY, S.dlMap);

    let updatedMeta = null;
    if (!inGhost && tid && S.threads.has(tid)) {
      const meta = S.threads.get(tid);
      const rest = threadMessages(tid);
      const last = rest[rest.length - 1];
      meta.msgCount = rest.length;
      meta.fileCount = rest.reduce((n, m) => n + (m.type === 'folder' ? (m.fileCount || m.entries?.length || 0) : (m.fileKey ? 1 : 0)), 0);
      meta.totalBytes = rest.reduce((n, m) => n + (m.fileSize || 0), 0);
      meta.preview = last
        ? (last.type === 'text'
          ? (last.text || '').replace(/\s+/g, ' ').slice(0, 48)
          : last.type === 'folder'
            ? `[文件夹] ${last.folderName} (${last.fileCount || 0} 个文件)`
            : `[文件] ${last.fileName}`)
        : '空对话';
      if (last) meta.updatedAt = last.createdAt;
      updatedMeta = meta;
    }

    S.selectMode = false;
    S.selectedIds.clear();
    renderRail();
    renderMain();

    try {
      if (keys.length) await S.client.deleteMany(keys);
      if (updatedMeta) await S.client.putJson(`threads/${tid}/meta.json`, updatedMeta);
      if (fileCnt > 0) await syncFilesStats();
      saveLocalCache();
      renderAside();
      toast(`已删除 ${totalCount} 条消息`);
    } catch (err) {
      toast('部分消息清理失败：' + err.message);
    }
  }

  $('#btnSelCancel').onclick = exitSelectMode;
  $('#btnSelAll').onclick = () => {
    const allIds = currentSelectableIds();
    if (!allIds.length) return;
    if (S.selectedIds.size === allIds.length) S.selectedIds.clear();
    else allIds.forEach(id => S.selectedIds.add(id));
    document.querySelectorAll('#streamIn .msg[data-mid]').forEach(el => {
      el.classList.toggle('selected', S.selectedIds.has(el.dataset.mid));
    });
    updateSelectBar();
  };
  $('#btnSelDelete').onclick = deleteSelectedMessages;

  /* ============================== Ghost / Ephemeral Mode ============================== */
  async function syncGhost({ quiet = false } = {}) {
    if (!S.client) return;
    try {
      const objs = await S.client.list('ephemeral/msgs/');
      const now = Date.now();
      const expiredKeys = [];
      const seenIds = new Set();
      let gotNew = false;

      for (const o of objs) {
        const mMatch = o.key.match(/^ephemeral\/msgs\/(\d+)-([^/]+)\.json$/);
        if (!mMatch) continue;
        const ts = Number(mMatch[1]);
        const mid = mMatch[2];
        if (now - ts > GHOST_TTL) {
          expiredKeys.push(o.key);
          const old = S.ghostMsgs.get(mid);
          if (old?.fileKey) expiredKeys.push(old.fileKey);
          if (old?.thumbKey) expiredKeys.push(old.thumbKey);
          S.ghostMsgs.delete(mid);
          S.ghostEtagMap.delete(o.key);
          continue;
        }
        seenIds.add(mid);
        if (!S.ghostEtagMap.has(o.key)) {
          const msg = await S.client.getJson(o.key).catch(() => null);
          if (msg && msg.id) {
            S.ghostMsgs.set(msg.id, msg);
            S.ghostEtagMap.set(o.key, o.etag);
            gotNew = true;
            if (S.client.mode === 'demo') {
              if (msg.thumbKey) await S.client.resolveBlobUrl(msg.thumbKey);
              if (msg.fileKey) await S.client.resolveBlobUrl(msg.fileKey);
            }
          }
        }
      }

      let ghostRemoved = false;
      for (const id of [...S.ghostMsgs.keys()]) {
        if (!seenIds.has(id)) { S.ghostMsgs.delete(id); S.selectedIds.delete(id); ghostRemoved = true; }
      }

      if (expiredKeys.length) {
        S.client.deleteMany(expiredKeys).catch(() => {});
      }

      if (S.ghostMode && (gotNew || ghostRemoved || !quiet)) {
        renderMain();
        if (gotNew) requestAnimationFrame(scrollBottom);
      }
    } catch {}
  }

  async function clearAllGhost() {
    if (!S.client) return;
    if (!confirm('立即从云端销毁全部无痕传输内容？')) return;
    try {
      const objs = await S.client.list('ephemeral/');
      await S.client.deleteMany(objs.map(o => o.key));
      S.ghostMsgs.clear();
      S.ghostEtagMap.clear();
      renderMain();
      toast('已彻底清空云端无痕内容');
    } catch (err) {
      toast('清空失败：' + err.message);
    }
  }

  function setGhostMode(on) {
    exitSelectMode();
    S.ghostMode = !!on;
    document.body.classList.toggle('ghost-mode', S.ghostMode);
    if (S.ghostMode) {
      S.activeId = null;
      setDrawer(false);
      renderRail();
      renderMain();
      syncGhost({ quiet: false });
      setTimeout(() => $('#ta').focus(), 80);
    } else {
      S.ghostMsgs.clear();
      S.ghostEtagMap.clear();
      renderRail();
      renderMain();
    }
  }

  function openThread(tid) {
    const meta = S.threads.get(tid);
    if (!meta) return;
    exitSelectMode();
    if (S.ghostMode) {
      S.ghostMode = false;
      S.ghostMsgs.clear();
      S.ghostEtagMap.clear();
      document.body.classList.remove('ghost-mode');
    }
    const wasHome = !S.activeId;
    S.activeId = tid;
    S.mobileTab = 'home';
    document.body.classList.remove('mtab-records', 'mtab-space');
    document.body.classList.add('mtab-home');
    document.querySelectorAll('#mobileTabCapsule .pd-tab-item').forEach(b => b.classList.toggle('on', b.dataset.mtab === 'home'));
    S.readMap[tid] = Math.max(S.readMap[tid] || 0, meta.updatedAt || Date.now());
    saveJson(READ_KEY, S.readMap);
    setDrawer(false);
    if (wasHome && window.matchMedia('(max-width:1023px)').matches) {
      try { history.pushState({ goatChat: tid }, ''); } catch {}
    }
    renderRail();
    renderMain();
    requestAnimationFrame(scrollBottom);
  }

  function goNewHome(opts) {
    const wantFocus = !(opts && opts.focus === false);
    exitSelectMode();
    if (S.ghostMode) {
      S.ghostMode = false;
      S.ghostMsgs.clear();
      S.ghostEtagMap.clear();
      document.body.classList.remove('ghost-mode');
    }
    S.activeId = null;
    S.mobileTab = 'home';
    document.body.classList.remove('mtab-records', 'mtab-space');
    document.body.classList.add('mtab-home');
    document.querySelectorAll('#mobileTabCapsule .pd-tab-item').forEach(b => b.classList.toggle('on', b.dataset.mtab === 'home'));
    setDrawer(false);
    renderRail();
    renderMain();
    if (wantFocus) setTimeout(() => $('#ta').focus(), 100);
  }

  function setMobileTab(tab) {
    S.mobileTab = tab || 'home';
    if (S.mobileTab !== 'home' && S.activeId) S.activeId = null;
    document.body.classList.toggle('mtab-home', S.mobileTab === 'home');
    document.body.classList.toggle('mtab-records', S.mobileTab === 'records');
    document.body.classList.toggle('mtab-space', S.mobileTab === 'space');
    document.querySelectorAll('#mobileTabCapsule .pd-tab-item').forEach(b => {
      b.classList.toggle('on', b.dataset.mtab === S.mobileTab);
    });
    renderMain();
    if (S.mobileTab === 'records') renderMobileRecords();
    if (S.mobileTab === 'space') renderMobileSpace();
  }

  function renderMobileDeck() {
    const d = new Date();
    const days = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    $('#heroDate').textContent = `${d.getMonth() + 1}月${d.getDate()}日 · ${days[d.getDay()]}`;

    const devs = S.devices.length ? S.devices : (S.device ? [S.device] : []);
    const onlineCnt = devs.filter(x => Date.now() - (x.lastSeen || 0) < 180000).length;
    if (S.ghostMode) {
      $('#heroBubbleCopy').textContent = '无痕传输已开启，消息和文件不会写入历史记录，15 分钟后或手动点击销毁按钮即从云端彻底清除。';
    } else if (S.cfg && S.cfg.mode === 'demo') {
      $('#heroBubbleCopy').textContent = '当前处于本地演示空间，你可以体验全部卡片与跨端传输界面，随时接入腾讯云 COS。';
    } else {
      $('#heroBubbleCopy').textContent = `重庆 COS 直连已就绪，当前 ${Math.max(1, onlineCnt)} 台设备在线。下方待续对话可直接打开或切换。`;
    }

    const deckWrap = $('#heroDeck');
    if (S.ghostMode) { deckWrap.hidden = true; return; }
    deckWrap.hidden = false;

    const candidates = sortedThreads().filter(t => !t.archived).slice(0, 5);
    const chip = $('#deckChip');
    const g1 = $('#deckGhost1');
    const g2 = $('#deckGhost2');

    if (!candidates.length) {
      g1.hidden = true;
      g2.hidden = true;
      chip.className = 'pd-chip sage';
      chip.innerHTML = '<svg class="i xs"><use href="#i-check"/></svg>';
      $('#deckSource').textContent = '一切就绪';
      $('#deckCounter').textContent = '0 of 0';
      $('#deckQuestion').textContent = 'All clear for today.';
      $('#deckRationale').textContent = '当前没有待继续的对话。在下方输入文字，或点击 + 选取图片与文件开始传输。';
      $('#btnDeckSkip').textContent = '看全部记录';
      $('#btnDeckOpen').textContent = '选择文件';
      $('#btnDeckSkip').onclick = () => setMobileTab('records');
      $('#btnDeckOpen').onclick = () => $('#filePicker').click();
      return;
    }

    if (S.deckIndex >= candidates.length) S.deckIndex = 0;
    const cur = candidates[S.deckIndex];
    const msgs = threadMessages(cur.id);
    const hasFiles = msgs.some(m => m.type !== 'text') || cur.hasFiles;

    g1.hidden = candidates.length < 2;
    g2.hidden = candidates.length < 3;

    chip.className = `pd-chip ${cur.pinned ? 'sage' : hasFiles ? 'butter' : 'mist'}`;
    chip.innerHTML = `<svg class="i xs"><use href="#i-${cur.pinned ? 'pin' : hasFiles ? 'folder' : 'chat'}"/></svg>`;
    $('#deckSource').textContent = cur.pinned ? '置顶对话' : hasFiles ? '含文件传输' : '最近对话';
    $('#deckCounter').textContent = `${S.deckIndex + 1} of ${candidates.length}`;
    $('#deckQuestion').textContent = cur.title || '新对话';
    const previewTxt = cur.preview ? `${cur.preview}（${cur.msgCount || msgs.length || 0} 条 · ${fmtRailTime(cur.updatedAt)}）` : '点击打开继续在此对话中传文件或文字。';
    $('#deckRationale').textContent = previewTxt;

    $('#btnDeckSkip').textContent = candidates.length > 1 ? '下一个' : '全部记录';
    $('#btnDeckOpen').textContent = '打开对话';
    $('#btnDeckSkip').onclick = () => {
      if (candidates.length > 1) {
        S.deckIndex = (S.deckIndex + 1) % candidates.length;
        renderMobileDeck();
      } else {
        setMobileTab('records');
      }
    };
    $('#btnDeckOpen').onclick = () => openThread(cur.id);
  }

  function renderMobileRecords() {
    const q = ($('#recSearchIn').value || '').trim().toLowerCase();
    const list = sortedThreads().filter(t => {
      if (!q) return true;
      return (t.title || '').toLowerCase().includes(q) || (t.preview || '').toLowerCase().includes(q);
    });
    const unreadCnt = list.filter(isUnread).length;
    $('#recCountTxt').textContent = `${list.length} 条对话`;
    $('#recUnreadDot').hidden = unreadCnt === 0;

    const card = $('#recListCard');
    if (!list.length) {
      card.innerHTML = `<div class="pd-empty-card"><h3>All clear for today.</h3><p>${q ? '没有匹配的对话或文件名' : '还没有历史对话，回到「传输」页即可开始'}</p></div>`;
      return;
    }

    card.innerHTML = list.map(t => {
      const tags = [];
      if (t.pinned) tags.push('<span class="pd-tag sage">置顶</span>');
      if (t.hasFiles) tags.push('<span class="pd-tag butter">含文件</span>');
      if (t.archived) tags.push('<span class="pd-tag mist">已归档</span>');
      if (isUnread(t)) tags.push('<span class="pd-tag butter">有新内容</span>');
      return `<button class="pd-row" type="button" data-mtid="${esc(t.id)}">
        <div class="pd-row-ico"><svg class="i xs"><use href="#i-${t.hasFiles ? 'folder' : 'chat'}"/></svg></div>
        <div class="pd-row-body">
          <div class="pd-row-top">
            <span class="pd-row-title">${esc(t.title || '新对话')}</span>
            <span class="pd-row-time">${fmtRailTime(t.updatedAt)}</span>
          </div>
          <div class="pd-row-sub">${esc(t.preview || '空对话')}</div>
          ${tags.length ? `<div class="pd-tags">${tags.join('')}</div>` : ''}
        </div>
      </button>`;
    }).join('');

    card.querySelectorAll('[data-mtid]').forEach(el => {
      el.onclick = () => openThread(el.dataset.mtid);
    });
  }

  function renderMobileSpace() {
    if (!S.cfg) return;
    const totalBytes = S.fileObjects.reduce((n, f) => n + (f.size || 0), 0);
    const gb = totalBytes / 1e9;
    const formatted = fmtSize(totalBytes);
    const parts = formatted.split(' ');
    $('#spUsedNum').innerHTML = `${esc(parts[0] || '0')}<span class="pd-fig-unit">${esc(parts[1] || 'B')}</span>`;
    $('#spFilesNum').textContent = String(S.fileObjects.length);
    $('#spCostTxt').textContent = S.cfg.mode === 'demo' ? '本地免费' : `≈ ¥${(gb * 0.10).toFixed(2)}/月`;

    const pct = Math.min(100, Math.round((gb / 50) * 100));
    const circ = 226.2;
    $('#spRingFill').setAttribute('stroke-dashoffset', String(circ - (circ * pct) / 100));
    $('#spRingPct').textContent = `${pct}%`;

    const devs = S.devices.length ? S.devices : (S.device ? [S.device] : []);
    $('#spSub').textContent = S.cfg.mode === 'demo' ? '本地演示空间' : `${S.cfg.region} · ${devs.length} 台设备`;
    $('#spDevCard').innerHTML = devs.map(d => {
      const online = Date.now() - (d.lastSeen || 0) < 180000;
      const isMe = S.device && d.id === S.device.id;
      return `<div class="pd-row">
        <div class="pd-row-ico"><svg class="i xs"><use href="#i-${devIconName(d.kind)}"/></svg></div>
        <div class="pd-row-body">
          <div class="pd-row-top">
            <span class="pd-row-title">${esc(d.name)}</span>
            <span class="pd-row-time">${online ? '在线' : fmtRailTime(d.lastSeen)}</span>
          </div>
          <div class="pd-row-sub">${isMe ? '当前正在使用的设备' : '已配对云端设备'}</div>
          ${isMe ? '<div class="pd-tags"><span class="pd-tag sage">本机</span></div>' : ''}
        </div>
      </div>`;
    }).join('');
  }

  window.addEventListener('popstate', () => {
    if (S.selectMode) { exitSelectMode(); return; }
    if (!$('#shareTargetModal').hidden) { $('#stCancel').click(); return; }
    if (!$('#previewModal').hidden) { closePreview(); return; }
    if (!$('#folderModal').hidden) { stepFolderBack(); return; }
    if (!$('#threadMenu').hidden) { closeThreadMenu(); return; }
    if (!$('#lightbox').hidden) { $('#lightbox').hidden = true; $('#lbImg').src = ''; return; }
    if ($('#aside').classList.contains('open')) { toggleAside(false); return; }
    if (document.body.classList.contains('drawer-open')) { setDrawer(false); return; }
    if (S.activeId) { S.activeId = null; renderRail(); renderMain(); }
  });

  // Android system back gesture / key (called from native MainActivity). Returns true if consumed in-app.
  window.__arcHandleBack = () => {
    try {
      if (S.selectMode) { exitSelectMode(); return true; }
      if (!$('#shareTargetModal').hidden) { $('#stCancel').click(); return true; }
      if (!$('#previewModal').hidden) { closePreview(); return true; }
      if (!$('#folderModal').hidden) { stepFolderBack(); return true; }
      if (!$('#threadMenu').hidden) { closeThreadMenu(); return true; }
      if (!$('#lightbox').hidden) { $('#lightbox').hidden = true; $('#lbImg').src = ''; return true; }
      if (!$('#scanModal').hidden) { const b = $('#btnScanClose'); if (b) b.click(); else $('#scanModal').hidden = true; return true; }
      if (!$('#pairModal').hidden) { $('#pairModal').hidden = true; return true; }
      if (!$('#installModal').hidden) { $('#installModal').hidden = true; return true; }
      if (!$('#textPromptModal').hidden) { $('#tpCancel').click(); return true; }
      if ($('#aside').classList.contains('open')) { toggleAside(false); return true; }
      if (document.body.classList.contains('drawer-open')) { setDrawer(false); return true; }
      if ($('#app').hidden) return false;
      if (S.activeId || S.ghostMode) { goNewHome({ focus: false }); $('#ta').blur(); return true; }
      if (S.mobileTab && S.mobileTab !== 'home') { setMobileTab('home'); return true; }
    } catch {}
    return false;
  };

  /* ============================== Thread Action Sheet (Long-Press / Right-Click) ============================== */
  let menuTid = null;
  function openThreadMenu(tid) {
    const t = S.threads.get(tid);
    if (!t) return;
    menuTid = tid;
    $('#tmTitle').textContent = t.title;
    $('#tmPinTxt').textContent = t.pinned ? '取消置顶' : '置顶对话';
    $('#tmArchiveTxt').textContent = t.archived ? '取消归档' : '归档对话';
    const hasFailedUps = S.uploads.some(u => u.error && u.tid === tid);
    $('#tmSelect').hidden = !(tid === S.activeId && (threadMessages(tid).length > 0 || hasFailedUps));
    $('#threadMenu').hidden = false;
    if (navigator.vibrate) try { navigator.vibrate(12); } catch {}
  }
  function closeThreadMenu() {
    menuTid = null;
    $('#threadMenu').hidden = true;
  }
  $('#tmCancel').onclick = closeThreadMenu;
  $('#threadMenu').onclick = (e) => { if (e.target === $('#threadMenu')) closeThreadMenu(); };
  $('#tmPin').onclick = () => {
    const tid = menuTid; closeThreadMenu();
    const t = S.threads.get(tid);
    if (!t) return;
    updateThreadMeta(tid, { pinned: !t.pinned });
    toast(!t.pinned ? '已置顶' : '已取消置顶');
  };
  $('#tmRename').onclick = async () => {
    const tid = menuTid; closeThreadMenu();
    const t = S.threads.get(tid);
    if (!t) return;
    const next = await askText('重命名对话', t.title || '');
    if (next && next.trim()) updateThreadMeta(tid, { title: next.trim(), autoTitle: false });
  };
  $('#tmArchive').onclick = () => {
    const tid = menuTid; closeThreadMenu();
    const t = S.threads.get(tid);
    if (!t) return;
    updateThreadMeta(tid, { archived: !t.archived });
    toast(!t.archived ? '已归档' : '已恢复到全部');
  };
  $('#tmSelect').onclick = () => {
    closeThreadMenu();
    enterSelectMode();
  };
  $('#tmDelete').onclick = () => {
    const tid = menuTid; closeThreadMenu();
    if (tid) deleteThread(tid);
  };

  /* ============================== Rail & Search ============================== */
  function isUnread(t) {
    if (t.id === S.activeId) return false;
    return (t.updatedAt || 0) > (S.readMap[t.id] || 0) && (t.msgCount || 0) > 0;
  }

  function highlight(text, q) {
    const e = esc(text || '');
    const k = esc(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return e.replace(new RegExp(k, 'gi'), m => `<span class="hit">${m}</span>`);
  }

  function renderRail() {
    const box = $('#railList');
    if (S.query) return renderLocalSearch();

    const list = sortedThreads();
    if (!list.length) {
      const msg = S.filter === 'archived' ? '没有已归档对话'
        : S.filter === 'pinned' ? '没有置顶对话'
        : S.filter === 'files' ? '暂无含文件的对话'
        : '直接在首页发消息即可创建';
      box.innerHTML = `<div style="padding:28px 14px;text-align:center;font-size:13px;color:var(--txt-3)">${msg}</div>`;
      return;
    }

    box.innerHTML = list.map(t => {
      const pin = t.pinned ? `<span class="item-pin"><svg class="i xs"><use href="#i-pin"/></svg></span>` : '';
      const unread = isUnread(t) ? `<span class="unread-dot"></span>` : '';
      return `<div class="item${t.id === S.activeId ? ' on' : ''}" role="button" tabindex="0" data-id="${t.id}">
        ${pin}
        <span class="item-body">
          <span class="item-title">${esc(t.title)}</span>
        </span>
        ${unread}
        <button class="item-more" type="button" data-more="${t.id}" title="更多操作" aria-label="更多操作"><svg class="i xs"><use href="#i-more"/></svg></button>
      </div>`;
    }).join('');

    box.querySelectorAll('.item').forEach(row => {
      const tid = row.dataset.id;
      let lpTimer = null;
      let lpFired = false;
      let sx = 0, sy = 0;

      row.addEventListener('touchstart', (e) => {
        if (e.target.closest('.item-more') || e.touches.length !== 1) return;
        lpFired = false;
        sx = e.touches[0].clientX;
        sy = e.touches[0].clientY;
        clearTimeout(lpTimer);
        lpTimer = setTimeout(() => {
          lpFired = true;
          openThreadMenu(tid);
        }, 420);
      }, { passive: true });

      row.addEventListener('touchmove', (e) => {
        if (!lpTimer || !e.touches.length) return;
        if (Math.hypot(e.touches[0].clientX - sx, e.touches[0].clientY - sy) > 10) {
          clearTimeout(lpTimer);
          lpTimer = null;
        }
      }, { passive: true });

      const cancelLp = () => { clearTimeout(lpTimer); lpTimer = null; };
      row.addEventListener('touchend', cancelLp, { passive: true });
      row.addEventListener('touchcancel', cancelLp, { passive: true });

      row.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        openThreadMenu(tid);
      });

      row.onclick = (e) => {
        if (lpFired) { lpFired = false; return; }
        if (e.target.closest('.item-more')) { e.stopPropagation(); openThreadMenu(tid); return; }
        openThread(tid);
      };
    });
  }

  function renderLocalSearch() {
    const box = $('#railList');
    const q = S.query.toLowerCase();
    const hits = [];

    for (const t of S.threads.values()) {
      if ((t.title || '').toLowerCase().includes(q)) {
        hits.push({ tid: t.id, mid: null, label: t.title, sub: '对话标题', ts: t.updatedAt || t.createdAt });
      }
      for (const m of threadMessages(t.id)) {
        const hay = m.type === 'text' ? (m.text || '') : (m.fileName || '');
        if (hay.toLowerCase().includes(q)) {
          hits.push({ tid: t.id, mid: m.id, label: hay, sub: t.title, ts: m.createdAt });
        }
      }
    }
    hits.sort((a, b) => (b.ts || 0) - (a.ts || 0));

    if (!hits.length) {
      box.innerHTML = `<div style="padding:28px 14px;text-align:center;font-size:13px;color:var(--txt-3)">没有找到「${esc(S.query)}」</div>`;
      return;
    }

    box.innerHTML = hits.slice(0, 60).map(h => `<button class="item" data-id="${h.tid}" data-mid="${h.mid || ''}">
      <span class="item-body">
        <span class="item-title">${highlight(h.label, S.query)}</span>
        <span class="item-sub">${esc(h.sub)} · ${fmtRailTime(h.ts)}</span>
      </span>
    </button>`).join('');

    box.querySelectorAll('.item').forEach(b => b.onclick = () => {
      openThread(b.dataset.id);
      if (b.dataset.mid) {
        requestAnimationFrame(() => {
          const el = document.querySelector(`[data-mid="${b.dataset.mid}"]`);
          if (el) {
            el.scrollIntoView({ block: 'center', behavior: 'smooth' });
            el.classList.add('flash');
            setTimeout(() => el.classList.remove('flash'), 1600);
          }
        });
      }
    });
  }

  /* ============================== Main / Stream ============================== */
  function devColorIdx(id) {
    let h = 0;
    for (let i = 0; i < (id || '').length; i++) h = (h * 31 + id.charCodeAt(i)) | 0;
    return Math.abs(h) % 5;
  }
  function devIconName(kind) { return kind === 'phone' ? 'phone' : kind === 'tablet' ? 'tablet' : 'laptop'; }
  function mediaUrl(key, opts) { return (!key || !S.client) ? '' : S.client.getSignedUrl(key, opts); }

  function handleDownloadEvent(ev) {
    if (!ev || !ev.id) return;
    if (ev.status === 'done') {
      S.dlLive.delete(ev.id);
      if (ev.uri) {
        S.dlMap[ev.id] = { uri: ev.uri, name: ev.name || '', mime: ev.mime || '', ts: Date.now() };
        saveJson(DL_KEY, S.dlMap);
      }
      renderMain();
      if (S.folderView) renderFolderBrowser();
      toast('下载完成：' + (ev.name || '文件'));
      return;
    }
    if (ev.status === 'error') {
      S.dlLive.delete(ev.id);
      renderMain();
      if (S.folderView) renderFolderBrowser();
      toast(ev.error ? '下载失败：' + ev.error : '下载失败，请重试');
      return;
    }
    const prev = S.dlLive.get(ev.id);
    S.dlLive.set(ev.id, ev);
    if (!prev) {
      renderMain();
      if (S.folderView) renderFolderBrowser();
    } else {
      patchDownload(ev);
    }
  }
  window.__goatDlEvent = handleDownloadEvent;
  if (window.GoatDesktop && typeof window.GoatDesktop.onDownloadEvent === 'function') {
    window.GoatDesktop.onDownloadEvent(handleDownloadEvent);
  }

  function patchDownload(ev) {
    const safeId = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(ev.id) : ev.id.replace(/"/g, '\\"');
    const rows = document.querySelectorAll(`[data-mid="${safeId}"], [data-fp-eid="${safeId}"]`);
    rows.forEach(row => {
      const bar = row.querySelector('.dl-prog .bar-fill');
      const txt = row.querySelector('.dl-prog .up-text');
      if (bar) bar.style.width = (ev.pct || 0) + '%';
      if (txt) txt.textContent = ev.total > 0
        ? `下载中 ${ev.pct}% · ${fmtSize(ev.loaded)} / ${fmtSize(ev.total)}`
        : `下载中 ${fmtSize(ev.loaded || 0)}…`;
    });
  }

  async function openWithOtherApp(m) {
    const saved = S.dlMap[m.id];
    if (saved && saved.uri) {
      if (window.GoatNative && typeof window.GoatNative.openDownloaded === 'function') {
        try { window.GoatNative.openDownloaded(saved.uri, m.fileName || saved.name, m.fileMime || saved.mime); return; } catch {}
      }
      if (window.GoatDesktop && typeof window.GoatDesktop.openLocalFile === 'function') {
        try { await window.GoatDesktop.openLocalFile(saved.uri); return; }
        catch { delete S.dlMap[m.id]; saveJson(DL_KEY, S.dlMap); }
      }
    }
    await triggerDownload(m, { openAfter: true });
  }

  async function triggerDownload(m, { openAfter = false } = {}) {
    if (!m || !m.fileKey) return;
    // Do NOT pass response-content-disposition with .apk/.ipa filename, because Tencent COS
    // returns 403 DownloadForbidden on default domain when .apk/.ipa appears in query or Content-Type.
    // All platforms (Android, Desktop, Web) already save using local `fileName`.
    const dlUrl = mediaUrl(m.fileKey);
    const fileName = m.fileName || 'file';
    const mime = m.fileMime || 'application/octet-stream';

    if (window.GoatNative && typeof window.GoatNative.downloadFile === 'function') {
      handleDownloadEvent({ id: m.id, status: 'downloading', loaded: 0, total: m.fileSize || 0, pct: 0 });
      try {
        window.GoatNative.downloadFile(m.id, dlUrl, fileName, mime, !!openAfter);
        return;
      } catch {}
    }

    if (window.GoatDesktop && typeof window.GoatDesktop.downloadFile === 'function') {
      handleDownloadEvent({ id: m.id, status: 'downloading', loaded: 0, total: m.fileSize || 0, pct: 0 });
      try {
        await window.GoatDesktop.downloadFile(m.id, dlUrl, fileName, !!openAfter);
        return;
      } catch (err) {
        handleDownloadEvent({ id: m.id, status: 'error', error: err.message });
        return;
      }
    }

    // Web browser fallback: stream fetch with live in-card progress bar
    handleDownloadEvent({ id: m.id, status: 'downloading', loaded: 0, total: m.fileSize || 0, pct: 0 });
    try {
      const res = await fetch(dlUrl);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const total = Number(res.headers.get('content-length') || m.fileSize || 0);
      const reader = res.body?.getReader();
      const chunks = [];
      let loaded = 0;
      if (reader) {
        let lastTick = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          loaded += value.length;
          const now = Date.now();
          if (now - lastTick > 100) {
            lastTick = now;
            handleDownloadEvent({ id: m.id, status: 'downloading', loaded, total, pct: total ? Math.min(99, Math.round(loaded / total * 100)) : 0 });
          }
        }
      } else {
        chunks.push(new Uint8Array(await res.arrayBuffer()));
      }
      const blobUrl = URL.createObjectURL(new Blob(chunks, { type: mime }));
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
      handleDownloadEvent({ id: m.id, status: 'done', loaded, total, pct: 100, uri: '', name: fileName, mime });
    } catch (err) {
      handleDownloadEvent({ id: m.id, status: 'error', error: err.message });
    }
  }

  let pvCleanup = null;
  function closePreview() {
    if (pvCleanup) { try { pvCleanup(); } catch {} pvCleanup = null; }
    $('#previewModal').hidden = true;
    $('#pvBody').innerHTML = '';
    $('#pvCopy').hidden = true;
  }
  $('#pvClose').onclick = closePreview;

  async function openFilePreview(m) {
    if (!m || !m.fileKey) return;
    const name = m.fileName || '未命名文件';
    const mime = m.fileMime || '';
    const inlineUrl = mediaUrl(m.fileKey);

    if (pvCleanup) { try { pvCleanup(); } catch {} pvCleanup = null; }
    $('#pvName').textContent = name;
    $('#pvSub').textContent = `${fmtSize(m.fileSize)} · ${extOf(name)}`;
    $('#pvCopy').hidden = true;
    $('#pvOpenExt').onclick = () => { closePreview(); openWithOtherApp(m); };
    $('#pvDownload').onclick = () => triggerDownload(m, { openAfter: false });

    const body = $('#pvBody');
    body.innerHTML = `<div class="dp-loading">正在准备文档预览…</div>`;
    $('#previewModal').hidden = false;

    try {
      if (window.ArcDocPreview && typeof window.ArcDocPreview.render === 'function') {
        await window.ArcDocPreview.render({
          url: inlineUrl,
          name,
          mime,
          size: m.fileSize || 0,
          container: body,
          fmtSize,
          onTextReady: (txt) => {
            $('#pvCopy').hidden = false;
            $('#pvCopy').onclick = () => copyText(txt, '已复制文本');
          },
          onCleanup: (fn) => { pvCleanup = fn; },
          onDownload: () => triggerDownload(m, { openAfter: false }),
          onOpenExt: () => { closePreview(); openWithOtherApp(m); }
        });
      } else {
        await openWithOtherApp(m);
        closePreview();
      }
    } catch (err) {
      body.innerHTML = `<div class="dp-fallback-card">
        <div class="dp-fb-badge">${esc(extOf(name))}</div>
        <h3 class="serif">预览加载失败</h3>
        <p>${esc(err.message || '请尝试下载或用其他应用打开')}</p>
        <div class="pd-pill-pair">
          <button type="button" class="pd-pill outlined" id="dpErrDl">下载到本地</button>
          <button type="button" class="pd-pill solid" id="dpErrOpen">用其他应用打开</button>
        </div>
      </div>`;
      body.querySelector('#dpErrDl').onclick = () => triggerDownload(m, { openAfter: false });
      body.querySelector('#dpErrOpen').onclick = () => { closePreview(); openWithOtherApp(m); };
    }
  }

  /* ============================== Folder File-Manager Browser ============================== */
  function entryToPseudoMsg(folderMsg, en) {
    return {
      id: `${folderMsg.id}::${en.path}`,
      fileKey: en.fileKey,
      thumbKey: en.thumbKey || null,
      fileName: en.name || (en.path || '').split('/').pop() || 'file',
      fileSize: en.size || 0,
      fileMime: en.mime || 'application/octet-stream'
    };
  }

  function openFolderBrowser(m) {
    if (!m || m.type !== 'folder') return;
    S.folderView = {
      msg: m,
      path: [],
      selectMode: false,
      selectedPaths: new Set(),
      query: ''
    };
    $('#fpSearchIn').value = '';
    $('#folderModal').hidden = false;
    renderFolderBrowser();
  }

  function closeFolderBrowser() {
    S.folderView = null;
    $('#folderModal').hidden = true;
    $('#fpBody').innerHTML = '';
    $('#fpSelBar').hidden = true;
  }

  function stepFolderBack() {
    if (!S.folderView) { closeFolderBrowser(); return; }
    if (S.folderView.selectMode) {
      S.folderView.selectMode = false;
      S.folderView.selectedPaths.clear();
      renderFolderBrowser();
      return;
    }
    if (S.folderView.path.length > 0) {
      S.folderView.path.pop();
      S.folderView.query = '';
      $('#fpSearchIn').value = '';
      renderFolderBrowser();
      return;
    }
    closeFolderBrowser();
  }

  $('#fpBack').onclick = stepFolderBack;
  $('#fpSearchIn').oninput = () => {
    if (!S.folderView) return;
    S.folderView.query = ($('#fpSearchIn').value || '').trim().toLowerCase();
    renderFolderBrowser();
  };
  $('#fpSelectToggle').onclick = () => {
    if (!S.folderView) return;
    S.folderView.selectMode = !S.folderView.selectMode;
    S.folderView.selectedPaths.clear();
    renderFolderBrowser();
  };
  $('#fpDownloadAll').onclick = async () => {
    if (!S.folderView) return;
    const fv = S.folderView;
    const prefix = fv.path.length ? fv.path.join('/') + '/' : '';
    const targets = (fv.msg.entries || []).filter(en => !prefix || (en.path || '').startsWith(prefix));
    if (!targets.length) return toast('当前目录没有文件');
    if (targets.length > 5 && !confirm(`确定依次下载当前目录下的全部 ${targets.length} 个文件？`)) return;
    toast(`开始下载 ${targets.length} 个文件…`);
    for (const en of targets) {
      await triggerDownload(entryToPseudoMsg(fv.msg, en), { openAfter: false });
    }
  };

  function getFolderLevelItems(fv) {
    const entries = fv.msg.entries || [];
    const prefix = fv.path.length ? fv.path.join('/') + '/' : '';
    const q = fv.query;

    if (q) {
      const files = entries.filter(en => {
        if (prefix && !(en.path || '').startsWith(prefix)) return false;
        return (en.name || '').toLowerCase().includes(q) || (en.path || '').toLowerCase().includes(q);
      });
      return { dirs: [], files };
    }

    const dirMap = new Map();
    const files = [];
    for (const en of entries) {
      const p = String(en.path || en.name || '').replace(/^\/+/, '');
      if (prefix && !p.startsWith(prefix)) continue;
      const rel = prefix ? p.slice(prefix.length) : p;
      const slash = rel.indexOf('/');
      if (slash > 0) {
        const dname = rel.slice(0, slash);
        const cur = dirMap.get(dname) || { name: dname, count: 0, size: 0 };
        cur.count += 1;
        cur.size += en.size || 0;
        dirMap.set(dname, cur);
      } else if (rel) {
        files.push(en);
      }
    }
    const dirs = [...dirMap.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    files.sort((a, b) => (a.name || '').localeCompare(b.name || '', 'zh-CN'));
    return { dirs, files };
  }

  function renderFolderBrowser() {
    const fv = S.folderView;
    if (!fv) return;
    const m = fv.msg;
    const { dirs, files } = getFolderLevelItems(fv);

    $('#fpTitle').textContent = m.folderName || m.fileName || '文件夹';
    $('#fpSub').textContent = `${m.fileCount || (m.entries?.length || 0)} 个文件 · ${fmtSize(m.fileSize || 0)}`;
    $('#fpSelectToggle').textContent = fv.selectMode ? '取消多选' : '多选';
    $('#fpSelBar').hidden = !fv.selectMode;

    // Breadcrumbs
    const crumbs = [
      `<button type="button" class="fp-crumb${fv.path.length === 0 ? ' on' : ''}" data-cidx="-1">${esc(m.folderName || '根目录')}</button>`
    ];
    fv.path.forEach((seg, idx) => {
      crumbs.push('<span class="fp-crumb-sep">/</span>');
      crumbs.push(`<button type="button" class="fp-crumb${idx === fv.path.length - 1 ? ' on' : ''}" data-cidx="${idx}">${esc(seg)}</button>`);
    });
    $('#fpCrumbs').innerHTML = crumbs.join('');
    $('#fpCrumbs').querySelectorAll('[data-cidx]').forEach(btn => {
      btn.onclick = () => {
        const idx = Number(btn.dataset.cidx);
        fv.path = idx < 0 ? [] : fv.path.slice(0, idx + 1);
        fv.selectedPaths.clear();
        renderFolderBrowser();
      };
    });

    const body = $('#fpBody');
    if (!dirs.length && !files.length) {
      body.innerHTML = `<div class="fp-card"><div class="pd-empty-card"><h3>空文件夹</h3><p>${fv.query ? '没有匹配的文件' : '此目录下暂无文件'}</p></div></div>`;
    } else {
      const dirHtml = dirs.map(d => `
        <button type="button" class="fp-row fp-dir-row" data-sub="${esc(d.name)}">
          <div class="fp-ico folder"><svg class="i sm"><use href="#i-folder"/></svg></div>
          <div class="fp-row-body">
            <div class="fp-row-name">${esc(d.name)}</div>
            <div class="fp-row-meta">${d.count} 个文件 · ${fmtSize(d.size)}</div>
          </div>
          <span class="fp-chev">›</span>
        </button>
      `).join('');

      const fileHtml = files.map(en => {
        const pm = entryToPseudoMsg(m, en);
        const ext = extOf(pm.fileName);
        const col = COLOR[ext] || '#6E6C67';
        const isDone = !!S.dlMap[pm.id];
        const isLive = S.dlLive.has(pm.id);
        const checked = fv.selectedPaths.has(en.path);
        const subDir = fv.query && en.path && en.path.includes('/') ? en.path.slice(0, en.path.lastIndexOf('/')) + ' · ' : '';
        const statusTxt = isLive ? '下载中…' : isDone ? '<span class="dl-ok">✓ 已下载</span>' : '点击预览';
        return `
          <div class="fp-row fp-file-row${checked ? ' selected' : ''}" data-fp-path="${esc(en.path)}" data-fp-eid="${esc(pm.id)}">
            ${fv.selectMode ? `<span class="fp-chk${checked ? ' on' : ''}"><svg class="i xs"><use href="#i-check"/></svg></span>` : ''}
            <div class="fico fp-ext-ico" style="--c:${col}">${esc(ext)}</div>
            <div class="fp-row-body">
              <div class="fp-row-name">${esc(pm.fileName)}</div>
              <div class="fp-row-meta">${esc(subDir)}${fmtSize(pm.fileSize)} · ${statusTxt}</div>
              ${dlProgressHtml(pm)}
            </div>
            ${fv.selectMode ? '' : `
              <div class="file-acts">
                <button class="fbtn${isDone ? ' ok-btn' : ''}" type="button" data-fp-open="${esc(en.path)}" title="用其他应用打开">
                  <svg class="i sm"><use href="#i-open"/></svg>
                </button>
                <button class="fbtn" type="button" data-fp-dl="${esc(en.path)}" title="下载此文件">
                  <svg class="i sm"><use href="#i-dl"/></svg>
                </button>
              </div>
            `}
          </div>
        `;
      }).join('');

      body.innerHTML = `<div class="fp-card">${dirHtml}${fileHtml}</div>`;
    }

    body.querySelectorAll('[data-sub]').forEach(btn => {
      btn.onclick = () => {
        fv.path.push(btn.dataset.sub);
        fv.selectedPaths.clear();
        renderFolderBrowser();
      };
    });

    const entryByPath = new Map((m.entries || []).map(en => [en.path, en]));
    body.querySelectorAll('.fp-file-row').forEach(row => {
      const p = row.dataset.fpPath;
      const en = entryByPath.get(p);
      if (!en) return;
      row.onclick = (e) => {
        if (e.target.closest('button')) return;
        if (fv.selectMode) {
          if (fv.selectedPaths.has(p)) fv.selectedPaths.delete(p);
          else fv.selectedPaths.add(p);
          renderFolderBrowser();
          return;
        }
        openFilePreview(entryToPseudoMsg(m, en));
      };
    });
    body.querySelectorAll('[data-fp-dl]').forEach(btn => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const en = entryByPath.get(btn.dataset.fpDl);
        if (en) triggerDownload(entryToPseudoMsg(m, en), { openAfter: false });
      };
    });
    body.querySelectorAll('[data-fp-open]').forEach(btn => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const en = entryByPath.get(btn.dataset.fpOpen);
        if (en) openWithOtherApp(entryToPseudoMsg(m, en));
      };
    });

    if (fv.selectMode) {
      const cnt = fv.selectedPaths.size;
      $('#fpSelCount').textContent = `已选 ${cnt} 项`;
      $('#fpSelDownload').disabled = cnt === 0;
      $('#fpSelAll').textContent = (files.length && files.every(f => fv.selectedPaths.has(f.path))) ? '取消全选' : '全选本层';
      $('#fpSelAll').onclick = () => {
        const allIn = files.length && files.every(f => fv.selectedPaths.has(f.path));
        if (allIn) files.forEach(f => fv.selectedPaths.delete(f.path));
        else files.forEach(f => fv.selectedPaths.add(f.path));
        renderFolderBrowser();
      };
      $('#fpSelDownload').onclick = async () => {
        const picks = [...fv.selectedPaths].map(p => entryByPath.get(p)).filter(Boolean);
        if (!picks.length) return;
        toast(`开始下载所选 ${picks.length} 个文件…`);
        fv.selectMode = false;
        fv.selectedPaths.clear();
        renderFolderBrowser();
        for (const en of picks) {
          await triggerDownload(entryToPseudoMsg(m, en), { openAfter: false });
        }
      };
    }
  }

  function dlProgressHtml(m) {
    const live = S.dlLive.get(m.id);
    if (!live) return '';
    const txt = live.total > 0
      ? `下载中 ${live.pct || 0}% · ${fmtSize(live.loaded || 0)} / ${fmtSize(live.total)}`
      : `下载中 ${fmtSize(live.loaded || 0)}…`;
    return `<div class="prog dl-prog">
      <div class="bar"><div class="bar-fill" style="width:${live.pct || 0}%"></div></div>
      <div class="up-text">${txt}</div>
    </div>`;
  }

  function renderMessage(m) {
    const mine = S.device && m.deviceId === S.device.id;
    const sel = S.selectMode && S.selectedIds.has(m.id);
    const cls = `msg ${mine ? 'mine' : 'theirs'}${sel ? ' selected' : ''}`;
    const chk = `<span class="sel-chk" aria-hidden="true"><svg class="i xs"><use href="#i-check"/></svg></span>`;
    const who = mine
      ? '<span class="dev">本机</span>'
      : `<span class="dev dev-${devColorIdx(m.deviceId)}"><svg class="i"><use href="#i-${devIconName(m.deviceKind)}"/></svg>${esc(m.deviceName || '其他设备')}</span>`;
    const meta = `<div class="msg-meta">${who}<span>${fmtClock(m.createdAt)}</span></div>`;

    if (m.type === 'text') {
      return `<div class="${cls}" data-mid="${m.id}">
        ${chk}${meta}
        <div class="bubble-wrap">
          <div class="bubble">${linkify(m.text)}</div>
          <button class="copy-btn" data-copy="${m.id}" title="复制"><svg class="i xs"><use href="#i-copy"/></svg></button>
        </div>
      </div>`;
    }

    if (m.type === 'folder') {
      const cnt = m.fileCount || (m.entries?.length || 0);
      return `<div class="${cls}" data-mid="${m.id}">
        ${chk}${meta}
        <div class="file folder-card clickable" data-folder="${m.id}">
          <div class="fico folder-ico"><svg class="i"><use href="#i-folder"/></svg></div>
          <div class="fbody">
            <div class="fname">${esc(m.folderName || m.fileName || '文件夹')}</div>
            <div class="fmeta">${cnt} 个文件 · ${fmtSize(m.fileSize || 0)} · 点击浏览文件夹</div>
          </div>
          <span class="folder-chev">›</span>
        </div>
      </div>`;
    }

    const dlUrl = mediaUrl(m.fileKey, { downloadName: m.fileName });
    const inlineUrl = mediaUrl(m.fileKey);
    const thumbUrl = m.thumbKey ? mediaUrl(m.thumbKey) : inlineUrl;
    const ext = extOf(m.fileName);

    if (m.type === 'image' && IMG_RE.test(m.fileMime || '')) {
      return `<div class="${cls}" data-mid="${m.id}">
        ${chk}${meta}
        <div class="media">
          <div class="thumb" data-lightbox="${m.id}">
            <img src="${esc(thumbUrl)}" alt="${esc(m.fileName)}" loading="lazy">
            ${m.thumbKey ? '<div class="pill">缩略图 · 点看原图</div>' : ''}
          </div>
          <div class="mcap">
            <div class="mcap-txt">
              <div class="mname">${esc(m.fileName)}</div>
              <div class="mmeta"><span>${fmtSize(m.fileSize)}</span>${S.dlMap[m.id] ? '<span class="dl-ok">✓ 已下载</span>' : `<span>${esc(ext)}</span>`}</div>
              ${dlProgressHtml(m)}
            </div>
            <div class="file-acts">
              ${S.dlMap[m.id] ? `<button class="fbtn ok-btn" type="button" data-open="${m.id}" title="用其他应用打开"><svg class="i sm"><use href="#i-open"/></svg></button>` : ''}
              <button class="fbtn" type="button" data-dl="${m.id}" title="下载原图">
                <svg class="i sm"><use href="#i-dl"/></svg>
              </button>
            </div>
          </div>
        </div>
      </div>`;
    }

    if (m.type === 'video' && VID_RE.test(m.fileMime || '')) {
      return `<div class="${cls}" data-mid="${m.id}">
        ${chk}${meta}
        <div class="media">
          <div class="thumb">
            <video src="${esc(inlineUrl)}" controls preload="metadata" playsinline></video>
            <div class="pill">视频</div>
          </div>
          <div class="mcap">
            <div class="mcap-txt">
              <div class="mname">${esc(m.fileName)}</div>
              <div class="mmeta"><span>${fmtSize(m.fileSize)}</span>${S.dlMap[m.id] ? '<span class="dl-ok">✓ 已下载</span>' : `<span>${esc(ext)}</span>`}</div>
              ${dlProgressHtml(m)}
            </div>
            <div class="file-acts">
              ${S.dlMap[m.id] ? `<button class="fbtn ok-btn" type="button" data-open="${m.id}" title="用其他应用打开"><svg class="i sm"><use href="#i-open"/></svg></button>` : ''}
              <button class="fbtn" type="button" data-dl="${m.id}" title="下载视频">
                <svg class="i sm"><use href="#i-dl"/></svg>
              </button>
            </div>
          </div>
        </div>
      </div>`;
    }

    const col = COLOR[ext] || '#7c776e';
    const isDone = !!S.dlMap[m.id];
    const isLive = S.dlLive.has(m.id);
    const subTxt = isLive ? '正在下载…' : isDone ? '<span class="dl-ok">✓ 已下载</span> · 点打开' : '点预览或用其他应用打开';
    return `<div class="${cls}" data-mid="${m.id}">
      ${chk}${meta}
      <div class="file clickable" data-preview="${m.id}">
        <div class="fico" style="--c:${col}">${esc(ext)}</div>
        <div class="fbody">
          <div class="fname">${esc(m.fileName)}</div>
          <div class="fmeta">${fmtSize(m.fileSize)} · ${subTxt}</div>
          ${dlProgressHtml(m)}
        </div>
        <div class="file-acts">
          <button class="fbtn${isDone ? ' ok-btn' : ''}" type="button" data-open="${m.id}" title="用其他应用打开">
            <svg class="i sm"><use href="#i-open"/></svg>
          </button>
          <button class="fbtn" type="button" data-dl="${m.id}" title="下载文件">
            <svg class="i sm"><use href="#i-dl"/></svg>
          </button>
        </div>
      </div>
    </div>`;
  }

  function renderUpload(up) {
    const ext = up.isFolder ? '' : extOf(up.name);
    const ico = up.isFolder
      ? `<div class="fico folder-ico"><svg class="i"><use href="#i-folder"/></svg></div>`
      : `<div class="fico" style="--c:${COLOR[ext] || '#d97757'}">${esc(ext)}</div>`;
    const isErr = !!up.error;
    const mid = 'up:' + up.key;
    const sel = isErr && S.selectMode && S.selectedIds.has(mid);
    const cls = `msg mine${isErr ? ' up-failed' : ''}${sel ? ' selected' : ''}`;
    const midAttr = isErr ? ` data-mid="${esc(mid)}"` : '';
    const chk = isErr ? `<span class="sel-chk" aria-hidden="true"><svg class="i xs"><use href="#i-check"/></svg></span>` : '';
    const delAct = isErr
      ? `<div class="file-acts"><button class="fbtn danger-btn" type="button" data-del-up="${esc(up.key)}" title="移除未发出的文件"><svg class="i sm"><use href="#i-trash"/></svg></button></div>`
      : '';
    return `<div class="${cls}" data-up="${esc(up.key)}"${midAttr}>
      ${chk}<div class="msg-meta"><span class="dev">本机</span><span>${isErr ? '上传失败' : '云直传中'}</span></div>
      <div class="file">
        ${ico}
        <div class="fbody">
          <div class="fname">${esc(up.name)}</div>
          <div class="fmeta">${fmtSize(up.size)}</div>
          <div class="prog">
            <div class="bar"><div class="bar-fill" style="width:${up.pct}%"></div></div>
            <div class="up-text">${isErr ? esc(up.error) : `${up.stage || '上传中'} ${up.pct}%${up.speed ? ' · ' + up.speed : ''}`}</div>
          </div>
        </div>
        ${delAct}
      </div>
    </div>`;
  }

  function renderMain() {
    const inGhost = S.ghostMode;
    const hasActive = !inGhost && S.activeId && S.threads.has(S.activeId);
    const ghostArr = inGhost ? [...S.ghostMsgs.values()].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0)) : [];
    const ghostUps = inGhost ? S.uploads.filter(u => u.tid === '__ghost__') : [];
    const showStream = hasActive || (inGhost && (ghostArr.length > 0 || ghostUps.length > 0));
    const isMobTab = window.matchMedia('(max-width:1023px)').matches;
    const onRecords = isMobTab && S.mobileTab === 'records' && !showStream;
    const onSpace = isMobTab && S.mobileTab === 'space' && !showStream;

    document.body.classList.toggle('in-thread', showStream);
    $('#hero').hidden = showStream || onRecords || onSpace;
    $('#mobileRecordsView').hidden = !onRecords;
    $('#mobileSpaceView').hidden = !onSpace;
    $('#stream').hidden = !showStream;
    $('#topTitleWrap').hidden = !showStream;
    $('#chatTopPair').hidden = !hasActive;
    $('#btnGhost').hidden = hasActive || onRecords || onSpace;
    $('#btnGhostClear').hidden = !(inGhost && ghostArr.length > 0);
    $('#btnTopInfo').hidden = hasActive || onSpace;

    $('#heroNormalIcon').hidden = inGhost;
    $('#heroGhostIcon').hidden = !inGhost;
    $('#heroGhostDesc').hidden = !inGhost;
    $('#btnHeroStatus').hidden = inGhost;

    if (!showStream) {
      if (S.selectMode) exitSelectMode();
      else updateSelectBar();
      $('#heroGreet').textContent = inGhost ? '无痕传输' : greetingText();
      renderMobileDeck();
      if (onRecords) renderMobileRecords();
      if (onSpace) renderMobileSpace();
      return;
    }

    let msgs, msgMap, activeUps;
    if (inGhost) {
      $('#mTitle').textContent = '无痕传输';
      $('#mMeta').textContent = `${ghostArr.length} 条临时内容 · 15 分钟自动焚毁`;
      msgs = ghostArr;
      msgMap = S.ghostMsgs;
      activeUps = ghostUps;
    } else {
      const t = S.threads.get(S.activeId);
      msgs = threadMessages(S.activeId);
      const bytes = msgs.reduce((n, m) => n + (m.fileSize || 0), 0);
      $('#mTitle').textContent = t.title;
      $('#mMeta').textContent = `${msgs.length} 条 · ${fmtSize(bytes)}${t.archived ? ' · 已归档' : ''}`;
      msgMap = S.messages.get(S.activeId) || new Map();
      activeUps = S.uploads.filter(u => u.tid === S.activeId);
    }

    let html = '';
    let lastDay = '';
    for (const m of msgs) {
      const day = fmtDay(m.createdAt);
      if (day !== lastDay) { html += `<div class="divider"><span>${day}</span></div>`; lastDay = day; }
      html += renderMessage(m);
    }
    html += activeUps.map(renderUpload).join('');
    $('#streamIn').innerHTML = html || `<div style="text-align:center;color:var(--txt-3);font-size:13px;padding:56px 0">输入文字，或点下方 + 发送图片和文件</div>`;

    $('#streamIn').querySelectorAll('[data-del-up]').forEach(btn => {
      btn.onclick = (e) => {
        if (S.selectMode) return;
        e.stopPropagation();
        S.uploads = S.uploads.filter(u => u.key !== btn.dataset.delUp);
        renderMain();
        toast('已移除未发出的文件');
      };
    });
    $('#streamIn').querySelectorAll('[data-copy]').forEach(btn => {
      btn.onclick = () => { if (S.selectMode) return; const m = msgMap.get(btn.dataset.copy); if (m) copyText(m.text, '已复制文字'); };
    });
    $('#streamIn').querySelectorAll('[data-dl]').forEach(btn => {
      btn.onclick = (e) => {
        if (S.selectMode) return;
        e.stopPropagation();
        const m = msgMap.get(btn.dataset.dl);
        if (m) triggerDownload(m, { openAfter: false });
      };
    });
    $('#streamIn').querySelectorAll('[data-open]').forEach(btn => {
      btn.onclick = (e) => {
        if (S.selectMode) return;
        e.stopPropagation();
        const m = msgMap.get(btn.dataset.open);
        if (m) openWithOtherApp(m);
      };
    });
    $('#streamIn').querySelectorAll('[data-folder]').forEach(card => {
      card.onclick = () => {
        if (S.selectMode) return;
        const m = msgMap.get(card.dataset.folder);
        if (m) openFolderBrowser(m);
      };
    });
    $('#streamIn').querySelectorAll('[data-preview]').forEach(card => {
      card.onclick = (e) => {
        if (S.selectMode) return;
        if (e.target.closest('button')) return;
        const m = msgMap.get(card.dataset.preview);
        if (m) openFilePreview(m);
      };
    });
    $('#streamIn').querySelectorAll('[data-lightbox]').forEach(el => {
      el.onclick = () => {
        if (S.selectMode) return;
        const m = msgMap.get(el.dataset.lightbox);
        if (!m) return;
        const dlUrl = mediaUrl(m.fileKey, { downloadName: m.fileName });
        $('#lbName').textContent = `${m.fileName} (${fmtSize(m.fileSize)})`;
        $('#lbImg').src = mediaUrl(m.fileKey);
        $('#lbDownload').href = dlUrl;
        $('#lbDownload').download = m.fileName;
        $('#lbDownload').onclick = (e) => {
          e.preventDefault();
          triggerDownload(m, { openAfter: false });
        };
        $('#lightbox').hidden = false;
      };
    });

    $('#streamIn').querySelectorAll('.msg[data-mid]').forEach(row => {
      const mid = row.dataset.mid;
      let lpTimer = null;
      let lpFired = false;
      let sx = 0, sy = 0;

      row.addEventListener('touchstart', (e) => {
        if (S.selectMode || e.touches.length !== 1) return;
        lpFired = false;
        sx = e.touches[0].clientX;
        sy = e.touches[0].clientY;
        clearTimeout(lpTimer);
        lpTimer = setTimeout(() => {
          lpFired = true;
          enterSelectMode(mid);
        }, 420);
      }, { passive: true });

      row.addEventListener('touchmove', (e) => {
        if (!lpTimer || !e.touches.length) return;
        if (Math.hypot(e.touches[0].clientX - sx, e.touches[0].clientY - sy) > 10) {
          clearTimeout(lpTimer);
          lpTimer = null;
        }
      }, { passive: true });

      const cancelLp = () => { clearTimeout(lpTimer); lpTimer = null; };
      row.addEventListener('touchend', cancelLp, { passive: true });
      row.addEventListener('touchcancel', cancelLp, { passive: true });

      row.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        if (!S.selectMode) enterSelectMode(mid);
        else toggleSelectMsg(mid);
      });

      row.addEventListener('click', (e) => {
        if (lpFired) { lpFired = false; e.preventDefault(); e.stopPropagation(); return; }
        if (!S.selectMode) return;
        if (Date.now() - selectEnteredAt < 350) { e.preventDefault(); e.stopPropagation(); return; }
        e.preventDefault();
        e.stopPropagation();
        toggleSelectMsg(mid);
      });
    });

    updateSelectBar();
  }

  function patchUpload(up) {
    const box = document.querySelector(`[data-up="${up.key}"]`);
    if (!box) return;
    const bar = box.querySelector('.bar-fill');
    const txt = box.querySelector('.up-text');
    if (bar) bar.style.width = up.pct + '%';
    if (txt) txt.textContent = up.error ? up.error : `${up.stage || '上传中'} ${up.pct}%${up.speed ? ' · ' + up.speed : ''}`;
  }

  function scrollBottom() { const el = $('#stream'); el.scrollTop = el.scrollHeight; }

  /* ============================== Aside ============================== */
  function renderAside() {
    if (!S.cfg) return;
    $('#cMode').textContent = S.cfg.mode === 'demo' ? '本地试用' : `腾讯云 COS (${S.cfg.region})`;
    $('#cHost').textContent = S.client ? S.client.host : '—';
    $('#cSync').textContent = S.lastSyncAt ? fmtClock(S.lastSyncAt) + ' 同步' : '同步中…';

    const devs = S.devices.length ? S.devices : (S.device ? [S.device] : []);
    const onlineCnt = devs.filter(d => Date.now() - (d.lastSeen || 0) < 180000).length;
    $('#devCount').textContent = `(${devs.length}/5)`;

    $('#heroPillText').textContent = S.cfg.mode === 'demo'
      ? '本地试用空间 · 点此配云端'
      : `重庆 COS 直连 · ${Math.max(1, onlineCnt)} 台在线`;
    $('#meSub').textContent = S.cfg.mode === 'demo' ? '本地试用' : `${devs.length} 台设备 · 直连`;

    $('#devList').innerHTML = devs.map(d => {
      const online = Date.now() - (d.lastSeen || 0) < 180000;
      const isMe = S.device && d.id === S.device.id;
      return `<div class="dev-row">
        <div class="dev-ico"><svg class="i sm"><use href="#i-${devIconName(d.kind)}"/></svg></div>
        <div class="dev-txt">
          <div class="dev-nm">${esc(d.name)}${isMe ? '<span class="tag">本机</span>' : ''}</div>
          <div class="dev-sub">${online ? '在线' : '最后活跃 ' + fmtRailTime(d.lastSeen)}</div>
        </div>
        ${isMe
          ? `<button class="dev-act" data-rendev="1" title="重命名本机"><svg class="i xs"><use href="#i-pencil"/></svg></button>`
          : `<button class="dev-act danger" data-deldev="${esc(d.id)}" title="移除旧设备记录"><svg class="i xs"><use href="#i-x"/></svg></button>`}
        <span class="dot ${online ? 'on' : 'off'}"></span>
      </div>`;
    }).join('');

    $('#devList').querySelectorAll('[data-rendev]').forEach(b => b.onclick = async () => {
      const next = await askText('修改本机名称', S.device?.name || '');
      if (!next || !next.trim()) return;
      S.device.name = next.trim();
      saveJson(DEV_KEY, S.device);
      await heartbeatDevice();
      await syncDevices();
      renderAside();
      toast('已更新本机名称');
    });

    $('#devList').querySelectorAll('[data-deldev]').forEach(b => b.onclick = async () => {
      const id = b.dataset.deldev;
      const d = S.devices.find(x => x.id === id);
      if (!confirm(`移除设备记录「${d?.name || id}」？\n（仅清理列表显示，不会删已发文件）`)) return;
      try {
        await S.client.deleteObject(`devices/${id}.json`);
        S.devices = S.devices.filter(x => x.id !== id);
        saveLocalCache();
        renderAside();
        toast('已移除设备记录');
      } catch (err) {
        toast('移除失败：' + err.message);
      }
    });

    const totalBytes = S.fileObjects.reduce((n, f) => n + (f.size || 0), 0);
    const gb = totalBytes / 1e9;
    $('#storeUsed').innerHTML = fmtSize(totalBytes).replace(' ', '<small>').replace(/(GB|MB|KB|B)$/, '$1</small>');
    $('#storeCost').textContent = S.cfg.mode === 'demo' ? '本地免费' : `≈ ¥${(gb * 0.10).toFixed(2)}/月`;
    $('#storeBar').style.width = Math.min(100, (gb / 50) * 100) + '%';
    $('#storeLegend').textContent = `${S.fileObjects.length} 个云文件 · 上行免费`;
    if (S.mobileTab === 'space') renderMobileSpace();
    if (S.mobileTab === 'home' && !S.activeId) renderMobileDeck();
  }

  /* ============================== Send Text & Files ============================== */
  async function appendMessage(tid, msg, fileBytes = 0) {
    if (!S.messages.has(tid)) S.messages.set(tid, new Map());
    S.messages.get(tid).set(msg.id, msg);

    const meta = S.threads.get(tid);
    if (meta) {
      if (meta.autoTitle) {
        const rawTitle = msg.type === 'text'
          ? msg.text.replace(/\s+/g, ' ').trim()
          : (msg.folderName || msg.fileName || meta.title);
        if (rawTitle) meta.title = rawTitle.slice(0, 18) + (rawTitle.length > 18 ? '…' : '');
        meta.autoTitle = false;
      }
      meta.updatedAt = msg.createdAt;
      meta.msgCount = S.messages.get(tid).size;
      meta.preview = msg.type === 'text'
        ? msg.text.replace(/\s+/g, ' ').slice(0, 48)
        : msg.type === 'folder'
          ? `[文件夹] ${msg.folderName} (${msg.fileCount || 0} 个文件)`
          : `[文件] ${msg.fileName}`;
      if (fileBytes > 0) {
        meta.fileCount = (meta.fileCount || 0) + (msg.type === 'folder' ? (msg.fileCount || 1) : 1);
        meta.totalBytes = (meta.totalBytes || 0) + fileBytes;
      }
      S.readMap[tid] = msg.createdAt;
      saveJson(READ_KEY, S.readMap);
    }

    renderRail();
    renderMain();
    requestAnimationFrame(scrollBottom);

    const msgKey = `threads/${tid}/msgs/${String(msg.createdAt).padStart(15, '0')}-${msg.id}.json`;
    await S.client.putJson(msgKey, msg);
    S.etagMap.set(msgKey, 'local_' + msg.id);
    if (meta) await S.client.putJson(`threads/${tid}/meta.json`, meta);
    saveLocalCache();
  }

  const ta = $('#ta');
  ta.addEventListener('input', () => {
    ta.style.height = '36px';
    ta.style.height = Math.min(120, Math.max(36, ta.scrollHeight)) + 'px';
  });
  ta.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); sendText(); }
  });
  $('#btnSend').onclick = sendText;

  async function sendText(overrideText) {
    const text = typeof overrideText === 'string' ? overrideText.trim() : ta.value.trim();
    if (!text) return;
    if (typeof overrideText !== 'string') { ta.value = ''; ta.style.height = '36px'; }

    if (S.ghostMode) {
      const msg = {
        id: 'g_' + randId(8), threadId: '__ghost__', type: 'text', text,
        deviceId: S.device.id, deviceName: S.device.name, deviceKind: S.device.kind, createdAt: Date.now()
      };
      S.ghostMsgs.set(msg.id, msg);
      renderMain();
      requestAnimationFrame(scrollBottom);
      try {
        const key = `ephemeral/msgs/${String(msg.createdAt).padStart(15, '0')}-${msg.id}.json`;
        await S.client.putJson(key, msg);
        S.ghostEtagMap.set(key, 'local_' + msg.id);
      } catch (err) {
        if (typeof overrideText !== 'string') ta.value = text;
        toast('发送失败：' + err.message);
      }
      return;
    }

    if (!S.activeId) await createThread();
    const tid = S.activeId;
    const msg = {
      id: 'm_' + randId(8), threadId: tid, type: 'text', text,
      deviceId: S.device.id, deviceName: S.device.name, deviceKind: S.device.kind, createdAt: Date.now()
    };
    try { await appendMessage(tid, msg); }
    catch (err) { if (typeof overrideText !== 'string') ta.value = text; toast('发送失败：' + err.message); }
  }

  let uploadSeq = 0;
  async function uploadFiles(files) {
    if (!files || !files.length) return;
    const inGhost = S.ghostMode;
    if (!inGhost && !S.activeId) await createThread();
    const tid = inGhost ? '__ghost__' : S.activeId;

    for (const file of files) {
      const up = { key: 'u_' + (++uploadSeq), tid, name: file.name || '未命名文件', size: file.size, pct: 0, speed: '', stage: '准备中', error: null };
      S.uploads.push(up);
      renderMain();
      requestAnimationFrame(scrollBottom);

      try {
        const fid = 'f_' + Date.now().toString(36) + '_' + randId(6);
        const fileKey = inGhost ? `ephemeral/files/${fid}` : `files/${fid}`;
        const mime = file.type || 'application/octet-stream';
        const kind = IMG_RE.test(mime) ? 'image' : VID_RE.test(mime) ? 'video' : 'file';

        let thumbKey = null;
        if (kind === 'image') {
          up.stage = '生成缩略图';
          patchUpload(up);
          const thumb = await makeThumbnail(file);
          if (thumb) {
            thumbKey = inGhost ? `ephemeral/thumbs/${fid}.jpg` : `thumbs/${fid}.jpg`;
            await S.client.putBlob(thumbKey, thumb.blob, { contentType: 'image/jpeg' });
          }
        }

        up.stage = file.size > 5 * 1024 * 1024 ? '分片直传' : '上传中';
        const started = performance.now();
        const uploadMime = (/\.(apk|ipa)$/i.test(file.name || '') || /package-archive/i.test(mime))
          ? 'application/octet-stream'
          : mime;
        await S.client.putBlob(fileKey, file, {
          contentType: uploadMime,
          onProgress: (loaded, total) => {
            up.pct = Math.min(99, Math.round((loaded / Math.max(1, total)) * 100));
            up.speed = fmtSpeed(loaded, performance.now() - started);
            patchUpload(up);
          }
        });
        up.pct = 100;
        patchUpload(up);

        const msg = {
          id: (inGhost ? 'g_' : 'm_') + randId(8), threadId: tid, type: kind, fileKey, thumbKey,
          fileName: file.name || 'file', fileSize: file.size, fileMime: mime,
          deviceId: S.device.id, deviceName: S.device.name, deviceKind: S.device.kind, createdAt: Date.now()
        };
        S.uploads = S.uploads.filter(u => u !== up);
        if (inGhost) {
          S.ghostMsgs.set(msg.id, msg);
          renderMain();
          requestAnimationFrame(scrollBottom);
          const key = `ephemeral/msgs/${String(msg.createdAt).padStart(15, '0')}-${msg.id}.json`;
          await S.client.putJson(key, msg);
          S.ghostEtagMap.set(key, 'local_' + msg.id);
        } else {
          await appendMessage(tid, msg, file.size);
          await syncFilesStats();
          renderAside();
        }
      } catch (err) {
        up.error = err.message || '上传失败';
        renderMain();
        toast('上传失败：' + up.error);
      }
    }
  }

  async function uploadFolder(folderName, items) {
    const cleanItems = (items || []).filter(it => it && it.file && !/(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini)$/i.test(it.path || it.file.name || ''));
    if (!cleanItems.length) {
      toast('文件夹为空，没有可上传的文件');
      return;
    }
    const inGhost = S.ghostMode;
    if (!inGhost && !S.activeId) await createThread();
    const tid = inGhost ? '__ghost__' : S.activeId;

    const totalBytes = cleanItems.reduce((n, it) => n + (it.file.size || 0), 0);
    const up = {
      key: 'u_' + (++uploadSeq),
      tid,
      name: folderName || '文件夹',
      size: totalBytes,
      pct: 0,
      speed: '',
      stage: `上传文件夹 0/${cleanItems.length}`,
      error: null,
      isFolder: true
    };
    S.uploads.push(up);
    renderMain();
    requestAnimationFrame(scrollBottom);

    try {
      const uploadedEntries = [];
      let doneBytes = 0;
      const started = performance.now();

      for (let i = 0; i < cleanItems.length; i++) {
        const { file, path } = cleanItems[i];
        const fid = 'f_' + Date.now().toString(36) + '_' + randId(6);
        const fileKey = inGhost ? `ephemeral/files/${fid}` : `files/${fid}`;
        const mime = file.type || 'application/octet-stream';
        const uploadMime = (/\.(apk|ipa)$/i.test(file.name || '') || /package-archive/i.test(mime))
          ? 'application/octet-stream'
          : mime;

        up.stage = `上传 ${i + 1}/${cleanItems.length} · ${file.name}`;
        patchUpload(up);

        let thumbKey = null;
        if (IMG_RE.test(mime) && file.size > 100 * 1024) {
          const thumb = await makeThumbnail(file);
          if (thumb) {
            thumbKey = inGhost ? `ephemeral/thumbs/${fid}.jpg` : `thumbs/${fid}.jpg`;
            await S.client.putBlob(thumbKey, thumb.blob, { contentType: 'image/jpeg' });
          }
        }

        await S.client.putBlob(fileKey, file, {
          contentType: uploadMime,
          onProgress: (loaded) => {
            const cur = doneBytes + loaded;
            up.pct = Math.min(99, Math.round((cur / Math.max(1, totalBytes)) * 100));
            up.speed = fmtSpeed(cur, performance.now() - started);
            patchUpload(up);
          }
        });
        doneBytes += file.size || 0;
        up.pct = Math.min(99, Math.round((doneBytes / Math.max(1, totalBytes)) * 100));
        patchUpload(up);

        uploadedEntries.push({
          path: (path || file.name || 'file').replace(/^\/+/, ''),
          name: file.name || 'file',
          size: file.size || 0,
          mime,
          fileKey,
          thumbKey
        });
      }

      up.pct = 100;
      patchUpload(up);

      const msg = {
        id: (inGhost ? 'g_' : 'm_') + randId(8),
        threadId: tid,
        type: 'folder',
        folderName: folderName || '文件夹',
        fileName: folderName || '文件夹',
        fileCount: uploadedEntries.length,
        fileSize: totalBytes,
        entries: uploadedEntries,
        deviceId: S.device.id,
        deviceName: S.device.name,
        deviceKind: S.device.kind,
        createdAt: Date.now()
      };
      S.uploads = S.uploads.filter(u => u !== up);
      if (inGhost) {
        S.ghostMsgs.set(msg.id, msg);
        renderMain();
        requestAnimationFrame(scrollBottom);
        const key = `ephemeral/msgs/${String(msg.createdAt).padStart(15, '0')}-${msg.id}.json`;
        await S.client.putJson(key, msg);
        S.ghostEtagMap.set(key, 'local_' + msg.id);
      } else {
        await appendMessage(tid, msg, totalBytes);
        await syncFilesStats();
        renderAside();
      }
      toast(`文件夹已上传（共 ${uploadedEntries.length} 个文件）`);
    } catch (err) {
      up.error = err.message || '文件夹上传失败';
      renderMain();
      toast('文件夹上传失败：' + up.error);
    }
  }

  function readAllDirEntries(dirEntry) {
    return new Promise((resolve, reject) => {
      const reader = dirEntry.createReader();
      const all = [];
      const pump = () => {
        reader.readEntries((batch) => {
          if (!batch || !batch.length) resolve(all);
          else { all.push(...batch); pump(); }
        }, reject);
      };
      pump();
    });
  }

  async function walkFsEntry(entry, prefix = '') {
    if (entry.isFile) {
      const file = await new Promise((res, rej) => entry.file(res, rej));
      return [{ file, path: prefix ? `${prefix}/${entry.name}` : entry.name }];
    }
    if (entry.isDirectory) {
      const kids = await readAllDirEntries(entry);
      const out = [];
      const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
      for (const k of kids) {
        const sub = await walkFsEntry(k, nextPrefix);
        out.push(...sub);
      }
      return out;
    }
    return [];
  }

  /* ============================== Paste, Clipboard, Drag ============================== */
  document.addEventListener('paste', (e) => {
    if ($('#app').hidden) return;
    const items = e.clipboardData?.items;
    if (!items) return;
    const files = [];
    for (const it of items) {
      if (it.kind === 'file') {
        const f = it.getAsFile();
        if (f) {
          const named = f.name && f.name !== 'image.png'
            ? f
            : new File([f], `截图-${fmtClock(Date.now()).replace(':', '')}.png`, { type: f.type || 'image/png' });
          files.push(named);
        }
      }
    }
    if (files.length) { e.preventDefault(); uploadFiles(files); }
  });

  $('#btnClip').onclick = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (!text.trim()) return toast('剪贴板里没有文字');
      await sendText(text);
      toast('已发送剪贴板文字');
    } catch {
      toast('读取剪贴板失败（请允许权限）');
    }
  };

  $('#filePicker').addEventListener('change', (e) => {
    const files = [...(e.target.files || [])];
    e.target.value = '';
    if (files.length) uploadFiles(files);
  });
  $('#btnFile').onclick = () => { const p = $('#filePicker'); p.accept = ''; p.click(); };
  $('#btnFolder').onclick = () => { $('#folderPicker').click(); };
  $('#btnImg').onclick = () => { const p = $('#filePicker'); p.accept = 'image/*,video/*'; p.click(); };
  $('#folderPicker').addEventListener('change', (e) => {
    const list = [...(e.target.files || [])];
    e.target.value = '';
    if (!list.length) return;
    const groups = new Map();
    for (const f of list) {
      const rel = f.webkitRelativePath || f.name;
      const slash = rel.indexOf('/');
      const root = slash > 0 ? rel.slice(0, slash) : '文件夹';
      const inner = slash > 0 ? rel.slice(slash + 1) : f.name;
      if (!groups.has(root)) groups.set(root, []);
      groups.get(root).push({ file: f, path: inner });
    }
    (async () => {
      for (const [folderName, items] of groups.entries()) {
        await uploadFolder(folderName, items);
      }
    })();
  });

  let dragDepth = 0;
  ['dragenter', 'dragover'].forEach(ev => document.addEventListener(ev, (e) => {
    if ($('#app').hidden) return;
    e.preventDefault();
    if (ev === 'dragenter') dragDepth++;
    $('#drop').classList.add('on');
  }));
  document.addEventListener('dragleave', (e) => {
    if ($('#app').hidden) return;
    e.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) $('#drop').classList.remove('on');
  });
  document.addEventListener('drop', async (e) => {
    if ($('#app').hidden) return;
    e.preventDefault();
    dragDepth = 0;
    $('#drop').classList.remove('on');

    // Capture webkitGetAsEntry synchronously BEFORE any await so directories are preserved!
    const dtItems = [...(e.dataTransfer?.items || [])];
    const fsEntries = dtItems
      .map(it => (typeof it.webkitGetAsEntry === 'function' ? it.webkitGetAsEntry() : null))
      .filter(Boolean);

    if (fsEntries.length && fsEntries.some(en => en.isDirectory)) {
      const looseFiles = [];
      for (const en of fsEntries) {
        if (en.isDirectory) {
          try {
            const kids = await readAllDirEntries(en);
            const collected = [];
            for (const k of kids) {
              const sub = await walkFsEntry(k, '');
              collected.push(...sub);
            }
            await uploadFolder(en.name, collected);
          } catch (err) {
            toast('读取文件夹失败：' + (err.message || err));
          }
        } else if (en.isFile) {
          try {
            const f = await new Promise((res, rej) => en.file(res, rej));
            if (f) looseFiles.push(f);
          } catch {}
        }
      }
      if (looseFiles.length) await uploadFiles(looseFiles);
      return;
    }

    if (e.dataTransfer?.files?.length) {
      uploadFiles([...e.dataTransfer.files]);
      return;
    }
    const uri = (e.dataTransfer?.getData('text/uri-list') || '').split(/\r?\n/).find(l => l && !l.startsWith('#')) || '';
    const rawPlain = (e.dataTransfer?.getData('text/plain') || '').trim();
    const candidate = uri || rawPlain;
    if (/^file:\/\//i.test(candidate)) {
      if (window.GoatDesktop && typeof window.GoatDesktop.readLocalFileUrl === 'function') {
        try {
          const res = await window.GoatDesktop.readLocalFileUrl(candidate);
          const f = new File([res.data], res.name, { type: res.mime || 'application/octet-stream' });
          uploadFiles([f]);
          return;
        } catch (err) {
          toast('读取本地文件失败：' + (err.message || '请从资源管理器拖入'));
          return;
        }
      }
      toast('网页版受浏览器限制无法直接读 file:// 链接，请从文件夹拖入或用桌面端');
      return;
    }
    if (candidate) sendText(candidate);
  });

  /* ============================== Navigation & Actions ============================== */
  $('#btnNew').onclick = goNewHome;
  $('#btnTopNew').onclick = goNewHome;
  $('#btnTopMore').onclick = () => { if (S.activeId) openThreadMenu(S.activeId); };
  $('#btnGhost').onclick = () => setGhostMode(!S.ghostMode);
  $('#btnGhostClear').onclick = clearAllGhost;
  $('#btnSync').onclick = () => syncAll({ quiet: false, includeStats: true });

  $('#q').addEventListener('input', (e) => { S.query = e.target.value.trim(); renderRail(); });

  $('#railNav').querySelectorAll('.nav-row').forEach(btn => btn.onclick = () => {
    S.filter = btn.dataset.f;
    $('#railNav').querySelectorAll('.nav-row').forEach(b => b.classList.toggle('on', b === btn));
    renderRail();
  });

  $('#btnRename').onclick = async () => {
    if (!S.activeId || S.ghostMode) return;
    const tid = S.activeId;
    const t = S.threads.get(tid);
    const next = await askText('重命名对话', t?.title || '');
    if (next && next.trim()) updateThreadMeta(tid, { title: next.trim(), autoTitle: false });
  };

  $('#lbClose').onclick = () => { $('#lightbox').hidden = true; $('#lbImg').src = ''; };
  $('#lightbox').onclick = (e) => { if (e.target === $('#lightbox') || e.target.classList.contains('lb-body')) { $('#lightbox').hidden = true; $('#lbImg').src = ''; } };

  $('#btnSwitchSpace').onclick = () => { toggleAside(false); showSetup(); };

  /* ============================== Pairing Modal & QR Scanner ============================== */
  function openPairModal() {
    if (!S.cfg || S.cfg.mode !== 'cos') return toast('接入腾讯云 COS 后可生成跨设备二维码');
    $('#genPass').value = '';
    $('#genOutBox').hidden = true;
    $('#genCodeOut').value = '';
    try {
      window.GoatQR.drawToCanvas($('#qrCanvas'), encodeDirectQrUrl(S.cfg), { size: 280, margin: 4 });
    } catch (err) {
      toast('二维码生成失败：' + err.message);
    }
    $('#pairModal').hidden = false;
  }
  $('#btnPairAside').onclick = () => { toggleAside(false); openPairModal(); };
  $('#btnPairClose').onclick = () => { $('#pairModal').hidden = true; };
  $('#pairModal').onclick = (e) => { if (e.target === $('#pairModal')) $('#pairModal').hidden = true; };

  $('#btnGenCode').onclick = async () => {
    const pass = $('#genPass').value.trim();
    if (pass.length < 4) return toast('请设至少 4 位临时口令');
    try {
      const code = await encodePairingCode({
        bucket: S.cfg.bucket, region: S.cfg.region, secretId: S.cfg.secretId, secretKey: S.cfg.secretKey, prefix: S.cfg.prefix || 'goat/'
      }, pass);
      $('#genCodeOut').value = code;
      $('#genOutBox').hidden = false;
      toast('加密配对码已生成');
    } catch (err) { toast(err.message); }
  };
  $('#btnCopyCode').onclick = () => copyText($('#genCodeOut').value, '已复制配对码');

  let scanStream = null;
  let scanRaf = 0;

  function stopScanner() {
    cancelAnimationFrame(scanRaf);
    scanRaf = 0;
    if (scanStream) { scanStream.getTracks().forEach(t => t.stop()); scanStream = null; }
    const v = $('#scanVideo');
    if (v) v.srcObject = null;
    $('#scanModal').hidden = true;
  }

  async function handleQrDetected(rawValue) {
    stopScanner();
    $('#setupErr').textContent = '';
    try {
      if (tryDecodeDirectPayload(rawValue)) {
        toast('识别成功，正在自动接入…');
        await connectFromScannedOrPasted(rawValue, '', $('#pairDeviceIn').value);
      } else {
        $('#pairCodeIn').value = rawValue;
        toast('已识别加密配对码，请输入口令');
        $('#pairPassIn').focus();
      }
    } catch (err) {
      $('#setupErr').textContent = err.message || '扫码接入失败';
    }
  }

  function decodeQrFromCanvas(canvas) {
    if (typeof window.jsQR !== 'function') return null;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const hit = window.jsQR(imgData.data, canvas.width, canvas.height, { inversionAttempts: 'dontInvert' });
    return hit ? hit.data : null;
  }

  async function startCameraScan() {
    $('#setupErr').textContent = '';
    const hasNative = 'BarcodeDetector' in window;
    const hasJsQr = typeof window.jsQR === 'function';
    if ((!hasNative && !hasJsQr) || !navigator.mediaDevices?.getUserMedia) {
      return toast('当前环境无法调用镜头，请点「从相册选二维码图片」');
    }
    try {
      const detector = hasNative ? new window.BarcodeDetector({ formats: ['qr_code'] }) : null;
      const offCanvas = document.createElement('canvas');
      scanStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
      const video = $('#scanVideo');
      video.srcObject = scanStream;
      await video.play();
      $('#scanModal').hidden = false;

      let lastCheck = 0;
      const tick = async (ts) => {
        if (!scanStream) return;
        if (ts - lastCheck >= 140 && video.readyState >= 2 && video.videoWidth > 0) {
          lastCheck = ts;
          try {
            let found = null;
            if (detector) {
              const codes = await detector.detect(video);
              if (codes && codes.length && codes[0].rawValue) found = codes[0].rawValue;
            }
            if (!found && hasJsQr) {
              const scale = Math.min(1, 640 / Math.max(video.videoWidth, video.videoHeight));
              offCanvas.width = Math.round(video.videoWidth * scale);
              offCanvas.height = Math.round(video.videoHeight * scale);
              offCanvas.getContext('2d').drawImage(video, 0, 0, offCanvas.width, offCanvas.height);
              found = decodeQrFromCanvas(offCanvas);
            }
            if (found) { await handleQrDetected(found); return; }
          } catch {}
        }
        scanRaf = requestAnimationFrame(tick);
      };
      scanRaf = requestAnimationFrame(tick);
    } catch {
      stopScanner();
      $('#setupErr').textContent = '无法打开相机（请允许权限，或点「从相册选二维码图片」）';
    }
  }

  async function scanQrFromPhotoFile(file) {
    if (!file) return;
    try {
      const bmp = await createImageBitmap(file);
      let found = null;
      if ('BarcodeDetector' in window) {
        try {
          const codes = await new window.BarcodeDetector({ formats: ['qr_code'] }).detect(bmp);
          if (codes && codes.length && codes[0].rawValue) found = codes[0].rawValue;
        } catch {}
      }
      if (!found && typeof window.jsQR === 'function') {
        const cv = document.createElement('canvas');
        const scale = Math.min(1, 1024 / Math.max(bmp.width, bmp.height));
        cv.width = Math.round(bmp.width * scale);
        cv.height = Math.round(bmp.height * scale);
        cv.getContext('2d').drawImage(bmp, 0, 0, cv.width, cv.height);
        found = decodeQrFromCanvas(cv);
      }
      bmp.close();
      if (!found) return toast('图片里没有识别到二维码');
      await handleQrDetected(found);
    } catch (err) { toast('识码失败：' + (err.message || '请重试')); }
  }

  $('#btnScanQr').onclick = startCameraScan;
  $('#btnScanClose').onclick = stopScanner;
  $('#scanModal').onclick = (e) => { if (e.target === $('#scanModal')) stopScanner(); };
  $('#btnScanPhoto').onclick = () => $('#qrPhotoPicker').click();
  $('#btnScanPickPhoto').onclick = () => { stopScanner(); $('#qrPhotoPicker').click(); };
  $('#qrPhotoPicker').addEventListener('change', (e) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (f) scanQrFromPhotoFile(f);
  });

  /* ============================== PWA Install & Share Target ============================== */
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    S.deferredPrompt = e;
    $('#btnInstallNow').hidden = false;
  });
  $('#btnInstallAside').onclick = () => { toggleAside(false); $('#installModal').hidden = false; $('#btnInstallNow').hidden = !S.deferredPrompt; };
  $('#btnInstallClose').onclick = () => { $('#installModal').hidden = true; };
  $('#installModal').onclick = (e) => { if (e.target === $('#installModal')) $('#installModal').hidden = true; };
  $('#btnInstallNow').onclick = async () => {
    if (!S.deferredPrompt) return;
    S.deferredPrompt.prompt();
    const res = await S.deferredPrompt.userChoice;
    S.deferredPrompt = null;
    $('#installModal').hidden = true;
    if (res.outcome === 'accepted') toast('正在安装为桌面 / 手机 App');
  };

  /* ============================== System Share Target Thread Picker ============================== */
  function pickShareTarget(summaryText) {
    return new Promise((resolve) => {
      setDrawer(false);
      toggleAside(false);
      if (!$('#folderModal').hidden) closeFolderBrowser();
      if (!$('#previewModal').hidden) closePreview();
      exitSelectMode();

      const ov = $('#shareTargetModal');
      const listEl = $('#stList');
      const searchIn = $('#stSearchIn');
      $('#stSummary').textContent = summaryText || '选择要发送的目标对话';
      searchIn.value = '';

      const allThreads = [...S.threads.values()].filter(t => !t.archived);
      $('#stSearchWrap').hidden = allThreads.length < 4;

      const done = (val) => {
        ov.hidden = true;
        $('#stCancel').onclick = null;
        ov.onclick = null;
        searchIn.oninput = null;
        listEl.innerHTML = '';
        resolve(val);
      };

      const renderList = () => {
        const q = (searchIn.value || '').trim().toLowerCase();
        const threads = allThreads
          .filter(t => !q || (t.title || '').toLowerCase().includes(q) || (t.preview || '').toLowerCase().includes(q))
          .sort((a, b) => {
            const aCur = !S.ghostMode && a.id === S.activeId ? 1 : 0;
            const bCur = !S.ghostMode && b.id === S.activeId ? 1 : 0;
            if (aCur !== bCur) return bCur - aCur;
            if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1;
            return (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0);
          });

        let html = '';
        if (!q || '新建对话'.includes(q)) {
          html += `<button type="button" class="st-row" data-st-mode="new">
            <span class="st-ico sage"><svg class="i sm"><use href="#i-plus"/></svg></span>
            <span class="st-body">
              <span class="st-title"><span>新建对话并发送</span></span>
              <span class="st-sub">创建一个新的独立对话</span>
            </span>
          </button>`;
        }
        if (!q || '无痕传输'.includes(q)) {
          html += `<button type="button" class="st-row" data-st-mode="ghost">
            <span class="st-ico mist"><svg class="i sm"><use href="#i-ghost"/></svg></span>
            <span class="st-body">
              <span class="st-title"><span>发到无痕传输</span></span>
              <span class="st-sub">不留历史，15 分钟后自动焚毁</span>
            </span>
          </button>`;
        }

        for (const t of threads) {
          const isCur = !S.ghostMode && t.id === S.activeId;
          const sub = t.preview || (t.msgCount ? `${t.msgCount} 条消息` : '空对话');
          html += `<button type="button" class="st-row" data-st-tid="${esc(t.id)}">
            <span class="st-ico"><svg class="i sm"><use href="#i-${t.pinned ? 'pin' : (t.fileCount ? 'folder' : 'chat')}"/></svg></span>
            <span class="st-body">
              <span class="st-title"><span>${esc(t.title || '新对话')}</span>${isCur ? '<span class="st-badge">当前对话</span>' : ''}</span>
              <span class="st-sub">${esc(sub)} · ${fmtRailTime(t.updatedAt || t.createdAt)}</span>
            </span>
          </button>`;
        }

        if (!html) {
          html = `<div style="padding:24px 14px;text-align:center;font-size:13px;color:var(--pd-secondary)">没有匹配的对话</div>`;
        }
        listEl.innerHTML = html;

        listEl.querySelectorAll('[data-st-mode]').forEach(btn => {
          btn.onclick = () => done({ mode: btn.dataset.stMode });
        });
        listEl.querySelectorAll('[data-st-tid]').forEach(btn => {
          btn.onclick = () => done({ mode: 'thread', tid: btn.dataset.stTid });
        });
      };

      renderList();
      searchIn.oninput = renderList;
      $('#stCancel').onclick = () => done(null);
      ov.onclick = (e) => { if (e.target === ov) done(null); };
      ov.hidden = false;
    });
  }

  async function dispatchSharedBatch({ files = [], texts = [] }) {
    const cleanFiles = (files || []).filter(Boolean);
    const cleanTexts = (texts || []).map(t => String(t || '').trim()).filter(Boolean);
    if (!cleanFiles.length && !cleanTexts.length) return false;

    const parts = [];
    if (cleanFiles.length) {
      const totalBytes = cleanFiles.reduce((n, f) => n + (f.size || 0), 0);
      const names = cleanFiles.slice(0, 2).map(f => f.name).join('、') + (cleanFiles.length > 2 ? ' 等' : '');
      parts.push(`${cleanFiles.length} 个文件（${fmtSize(totalBytes)}）：${names}`);
    }
    if (cleanTexts.length) {
      parts.push(`文字：${cleanTexts[0].slice(0, 48)}`);
    }
    const choice = await pickShareTarget('准备发送 ' + parts.join(' · '));
    if (!choice) return false;

    if (choice.mode === 'ghost') {
      setGhostMode(true);
    } else if (choice.mode === 'new') {
      if (S.ghostMode) setGhostMode(false);
      const meta = await createThread();
      openThread(meta.id);
    } else if (choice.mode === 'thread' && choice.tid) {
      openThread(choice.tid);
    }

    for (const t of cleanTexts) await sendText(t);
    if (cleanFiles.length) await uploadFiles(cleanFiles);
    return true;
  }

  async function checkSharedInbox() {
    const params = new URLSearchParams(location.search);
    if (params.get('shared') !== '1') return;
    history.replaceState(null, '', './');
    try {
      const payload = await new Promise((resolve) => {
        const req = indexedDB.open('transfer_goat_share_inbox', 1);
        req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains('inbox')) req.result.createObjectStore('inbox', { keyPath: 'id' }); };
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction('inbox', 'readwrite');
          const store = tx.objectStore('inbox');
          const g = store.get('latest');
          g.onsuccess = () => { const val = g.result; if (val) store.delete('latest'); resolve(val || null); };
          g.onerror = () => resolve(null);
        };
        req.onerror = () => resolve(null);
      });
      if (!payload) return;
      const sent = await dispatchSharedBatch({
        files: payload.files || [],
        texts: payload.text ? [payload.text] : []
      });
      toast(sent ? '已接收系统分享内容' : '已取消分享');
    } catch {}
  }

  let consumingNativeShares = false;
  async function consumeNativeShares() {
    if (consumingNativeShares || !S.client) return;
    if (!window.GoatNative || typeof window.GoatNative.consumePendingShares !== 'function') return;
    consumingNativeShares = true;
    const cleanupPaths = [];
    try {
      const raw = window.GoatNative.consumePendingShares();
      const items = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(items) || !items.length) return;

      const allFiles = [];
      const allTexts = [];
      for (const item of items) {
        if (item.files && item.files.length) {
          for (const f of item.files) {
            try {
              let blob = null;
              if (f.path) {
                const encodedPath = f.path.split('/').map(seg => encodeURIComponent(seg)).join('/');
                try {
                  const res = await fetch(`${location.origin}/_capacitor_file_${encodedPath}`);
                  if (res.ok) blob = await res.blob();
                } catch {}
                if (!blob && typeof window.GoatNative.readSharedFileBase64 === 'function') {
                  const b64 = window.GoatNative.readSharedFileBase64(f.path);
                  if (b64) {
                    const bin = atob(b64);
                    const bytes = new Uint8Array(bin.length);
                    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
                    blob = new Blob([bytes], { type: f.mime || 'application/octet-stream' });
                  }
                }
              }
              if (blob) {
                allFiles.push(new File([blob], f.name || 'shared_file', { type: f.mime || blob.type || 'application/octet-stream' }));
                if (f.path) cleanupPaths.push(f.path);
              }
            } catch {}
          }
        } else if (item.text) {
          allTexts.push(item.text);
        }
      }

      if (!allFiles.length && !allTexts.length) return;
      const sent = await dispatchSharedBatch({ files: allFiles, texts: allTexts });
      if (sent) {
        toast(allFiles.length ? `已发送系统分享的 ${allFiles.length} 个文件` : '已发送系统分享的文字');
      } else {
        toast('已取消分享');
      }
    } catch (err) {
      toast('接收系统分享失败：' + (err.message || '请重试'));
    } finally {
      if (cleanupPaths.length && window.GoatNative && typeof window.GoatNative.deleteSharedFile === 'function') {
        cleanupPaths.forEach(p => { try { window.GoatNative.deleteSharedFile(p); } catch {} });
      }
      consumingNativeShares = false;
    }
  }
  window.__goatNativeShare = () => { if (S.client) consumeNativeShares(); };

  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!$('#shareTargetModal').hidden) { $('#stCancel').click(); return; }
      if (S.selectMode) { exitSelectMode(); return; }
      $('#pairModal').hidden = true;
      $('#installModal').hidden = true;
      $('#lightbox').hidden = true;
      closePreview();
      closeThreadMenu();
      stopScanner();
      setDrawer(false);
      toggleAside(false);
    }
  });

  /* ============================== Start ============================== */
  (async function init() {
    if (location.hash && location.hash.startsWith('#q=')) {
      const rawHash = location.hash;
      try { history.replaceState(null, '', location.pathname + location.search); } catch {}
      try {
        const directCfg = tryDecodeDirectPayload(rawHash);
        if (directCfg) {
          const client = new CosClient(directCfg);
          await client.testConnection();
          ensureDevice();
          saveJson(CFG_KEY, directCfg);
          await bootWithConfig(directCfg);
          toast('扫码接入成功');
          return;
        }
      } catch (err) {
        showSetup('扫码接入失败：' + (err.message || '请确认 COS 跨域配置'));
        return;
      }
    }

    const saved = loadJson(CFG_KEY, null);
    if (saved && (saved.mode === 'demo' || (saved.mode === 'cos' && saved.bucket && saved.secretId && saved.secretKey))) {
      try { await bootWithConfig(saved); }
      catch (err) { showSetup('上次配置连接失败：' + err.message); }
    } else {
      showSetup();
    }
  })();
})();
