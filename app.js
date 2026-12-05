'use strict';

(() => {
  const { CosClient, LocalDemoClient, encodePairingCode, decodePairingCode } = window.GoatCloud;

  const CFG_KEY = 'goat_cloud_cfg_v1';
  const DEV_KEY = 'goat_cloud_device_v1';
  const READ_KEY = 'goat_cloud_read_v1';
  const CACHE_PREFIX = 'goat_cloud_cache_v1_';

  const IMG_RE = /^image\/(jpeg|png|gif|webp|avif|bmp|svg\+xml)$/i;
  const THUMB_RE = /^image\/(jpeg|png|webp|avif|bmp)$/i;
  const VID_RE = /^video\//i;
  const COLOR = {
    PDF: '#e2605f', DOC: '#5b8cff', DOCX: '#5b8cff', XLS: '#38d39f', XLSX: '#38d39f',
    PPT: '#f0a63c', PPTX: '#f0a63c', ZIP: '#f0a63c', RAR: '#f0a63c', '7Z': '#f0a63c',
    DMG: '#8a6bff', APK: '#38d39f', EXE: '#5b8cff', MOV: '#8a6bff', MP4: '#8a6bff',
    TXT: '#98a0ac', MD: '#98a0ac', JSON: '#4ed3a6', JPG: '#38d39f', PNG: '#38d39f', WEBP: '#38d39f'
  };

  /* ============================== State ============================== */
  const S = {
    cfg: null,
    client: null,
    device: null,
    devices: [],
    threads: new Map(),      // tid -> meta
    messages: new Map(),     // tid -> Map(msgId -> msg)
    etagMap: new Map(),      // cos key -> etag
    fileObjects: [],         // [{ key, size }]
    activeId: null,
    filter: 'all',
    query: '',
    uploads: [],
    syncing: false,
    lastSyncAt: 0,
    readMap: loadJson(READ_KEY, {}),
    deferredPrompt: null
  };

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

  /* ============================== Toast ============================== */
  let toastTimer = null;
  function toast(msg) {
    const el = $('#toast');
    el.textContent = msg;
    el.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('on'), 2400);
  }

  /* ============================== Linkify & Copy ============================== */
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
          const tw = Math.max(1, Math.round(w * scale));
          const th = Math.max(1, Math.round(h * scale));
          const canvas = document.createElement('canvas');
          canvas.width = tw;
          canvas.height = th;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, tw, th);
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

  /* ============================== Cache Persistence ============================== */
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
      for (const [tid, mMap] of S.messages.entries()) {
        msgs[tid] = [...mMap.values()].slice(-200);
      }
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
      $('#cfgRegion').value = S.cfg.region || 'ap-chengdu';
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
      if (!cfg.bucket.includes('-')) {
        throw new Error('存储桶名格式应为 名称-APPID，例如 transfer-goat-1300000000');
      }
      const client = new CosClient(cfg);
      await client.testConnection();
      ensureDevice($('#cfgDevice').value.trim());
      saveJson(CFG_KEY, cfg);
      await bootWithConfig(cfg);
      toast('已接入腾讯云 COS');
    } catch (err) {
      $('#setupErr').textContent = err.message || '连接失败，请检查 Bucket/Region/密钥和 CORS 设置';
    } finally {
      btn.disabled = false;
      btn.textContent = '验证并接入云空间';
    }
  });

  const WEB_BASE = 'https://lesliecyx17-ship-it.github.io/transfer-goat/';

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
    return {
      mode: 'cos',
      bucket: obj.b,
      region: obj.r,
      secretId: obj.i,
      secretKey: obj.k,
      prefix: obj.p || 'goat/'
    };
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
    toast('已进入本地试用空间');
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
    if (!document.hidden && S.client) {
      syncAll({ quiet: true });
    }
  });

  async function heartbeatDevice() {
    if (!S.client || !S.device) return;
    S.device.lastSeen = Date.now();
    saveJson(DEV_KEY, S.device);
    try {
      await S.client.putJson(`devices/${S.device.id}.json`, S.device);
    } catch {}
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
    try {
      const objs = await S.client.list('files/');
      S.fileObjects = objs;
    } catch {}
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

      for (const o of objs) {
        const mMeta = o.key.match(/^threads\/([^/]+)\/meta\.json$/);
        if (mMeta) {
          seenThreads.add(mMeta[1]);
          metaObjs.push({ tid: mMeta[1], obj: o });
          continue;
        }
        const mMsg = o.key.match(/^threads\/([^/]+)\/msgs\/([^/]+)\.json$/);
        if (mMsg) {
          msgObjs.push({ tid: mMsg[1], obj: o });
        }
      }

      // Prune remotely deleted threads
      for (const tid of [...S.threads.keys()]) {
        if (!seenThreads.has(tid)) {
          S.threads.delete(tid);
          S.messages.delete(tid);
          if (S.activeId === tid) S.activeId = null;
        }
      }

      // Fetch only changed meta.json
      const metaFetches = metaObjs.filter(({ obj }) => S.etagMap.get(obj.key) !== obj.etag || !S.threads.has(obj.key.split('/')[1]));
      await Promise.all(metaFetches.map(async ({ tid, obj }) => {
        const meta = await S.client.getJson(obj.key).catch(() => null);
        if (meta && meta.id) {
          S.threads.set(tid, meta);
          S.etagMap.set(obj.key, obj.etag);
        }
      }));

      // Fetch only new message objects (append-only => immutable!)
      const newMsgObjs = msgObjs.filter(({ obj }) => !S.etagMap.has(obj.key));
      let activeGotNew = false;

      // Batch fetch in chunks of 8 to stay polite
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

      // Mark active thread as read
      if (S.activeId && S.threads.has(S.activeId)) {
        const t = S.threads.get(S.activeId);
        S.readMap[S.activeId] = Math.max(S.readMap[S.activeId] || 0, t.updatedAt || Date.now());
        saveJson(READ_KEY, S.readMap);
      }

      S.lastSyncAt = Date.now();
      saveLocalCache();
      renderRail();
      renderAside();
      if (activeGotNew || !quiet) {
        renderStream();
        if (activeGotNew) requestAnimationFrame(scrollBottom);
      }
      if (!S.activeId && window.matchMedia('(min-width:1024px)').matches) {
        const list = sortedThreads();
        if (list.length) openThread(list[0].id);
        else renderEmpty();
      }
      $('#syncDot').className = 'dot on';
    } catch (err) {
      $('#syncDot').className = 'dot off';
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
      id: 't_demo_1',
      title: '给 iPad 的设计素材',
      autoTitle: false,
      pinned: true,
      archived: false,
      createdAt: now - 3600000,
      updatedAt: now - 120000,
      preview: '封面草图.png · 缩略图省流示例',
      fileCount: 1,
      totalBytes: 0,
      msgCount: 2
    };
    const t2 = {
      id: 't_demo_2',
      title: '常用网址与部署笔记',
      autoTitle: false,
      pinned: false,
      archived: false,
      createdAt: now - 7200000,
      updatedAt: now - 900000,
      preview: '配好腾讯云 COS 后，5 台设备关机也能直连互传',
      fileCount: 0,
      totalBytes: 0,
      msgCount: 1
    };

    // Create a crisp demo PNG via Canvas
    const cv = document.createElement('canvas');
    cv.width = 720; cv.height = 420;
    const ctx = cv.getContext('2d');
    const grad = ctx.createLinearGradient(0, 0, 720, 420);
    grad.addColorStop(0, '#1e293b');
    grad.addColorStop(0.5, '#3b5bdb');
    grad.addColorStop(1, '#7950f2');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 720, 420);
    ctx.fillStyle = 'rgba(255,255,255,0.92)';
    ctx.font = 'bold 38px sans-serif';
    ctx.fillText('传输GOAT · 云直连 App', 56, 190);
    ctx.fillStyle = 'rgba(255,255,255,0.72)';
    ctx.font = '22px sans-serif';
    ctx.fillText('腾讯云 COS 直连 · 0 机场额度 · 自动缩略图', 56, 240);
    const demoBlob = await new Promise(r => cv.toBlob(r, 'image/png'));
    const demoThumb = await makeThumbnail(new File([demoBlob], '封面草图.png', { type: 'image/png' }));

    await S.client.putBlob('files/demo_img_1', demoBlob, { contentType: 'image/png' });
    if (demoThumb) await S.client.putBlob('thumbs/demo_img_1.jpg', demoThumb.blob, { contentType: 'image/jpeg' });
    t1.totalBytes = demoBlob.size;

    const m1 = {
      id: 'm_demo_1', threadId: t1.id, type: 'text',
      text: '这个是本地试用空间。你可以直接拖文件、Ctrl+V 粘贴截图，或者右上角开新对话，体验「像 Agent 一样多个聊天入口」。',
      deviceId: S.device.id, deviceName: S.device.name, deviceKind: S.device.kind, createdAt: now - 3500000
    };
    const m2 = {
      id: 'm_demo_2', threadId: t1.id, type: 'image',
      fileKey: 'files/demo_img_1', thumbKey: demoThumb ? 'thumbs/demo_img_1.jpg' : null,
      fileName: '封面草图.png', fileSize: demoBlob.size, fileMime: 'image/png',
      deviceId: 'd_demo_ipad', deviceName: 'iPad Pro', deviceKind: 'tablet', createdAt: now - 120000
    };
    const m3 = {
      id: 'm_demo_3', threadId: t2.id, type: 'text',
      text: '配好腾讯云 COS 后（成都/重庆机房），点右下角「切换/重配云空间」接入真实桶，所有手机/平板/电脑直连 20–50 MB/s，0 代理额度。',
      deviceId: S.device.id, deviceName: S.device.name, deviceKind: S.device.kind, createdAt: now - 900000
    };

    await S.client.putJson(`threads/${t1.id}/meta.json`, t1);
    await S.client.putJson(`threads/${t2.id}/meta.json`, t2);
    await S.client.putJson(`threads/${t1.id}/msgs/${String(m1.createdAt).padStart(15, '0')}-${m1.id}.json`, m1);
    await S.client.putJson(`threads/${t1.id}/msgs/${String(m2.createdAt).padStart(15, '0')}-${m2.id}.json`, m2);
    await S.client.putJson(`threads/${t2.id}/msgs/${String(m3.createdAt).padStart(15, '0')}-${m3.id}.json`, m3);
    await S.client.putJson('devices/d_demo_ipad.json', { id: 'd_demo_ipad', name: 'iPad Pro', kind: 'tablet', lastSeen: now - 30000 });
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

    const badge = $('#modeBadge');
    badge.textContent = cfg.mode === 'demo' ? '试用' : 'COS';
    badge.classList.toggle('demo', cfg.mode === 'demo');

    loadLocalCache();
    showApp();
    renderRail();
    renderAside();

    if (cfg.mode === 'demo') await seedDemoIfEmpty();
    await heartbeatDevice();
    await syncAll({ quiet: false, includeStats: true });

    const list = sortedThreads();
    if (window.matchMedia('(min-width:1024px)').matches && list.length && !S.activeId) {
      openThread(list[0].id);
    } else if (!S.activeId) {
      renderEmpty();
    }

    startPolling();
    await checkSharedInbox();
  }

  /* ============================== Thread CRUD ============================== */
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

    openThread(id);
    setTimeout(() => $('#ta').focus(), 80);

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
    renderStream();
    saveLocalCache();
    try {
      await S.client.putJson(`threads/${tid}/meta.json`, meta);
    } catch (err) {
      toast('更新失败：' + err.message);
    }
  }

  async function deleteThread(tid) {
    const meta = S.threads.get(tid);
    if (!meta) return;
    if (!confirm(`确定删除对话「${meta.title}」？\n里面的全部消息和云端文件也会一并清理（节省存储费）。`)) return;

    const msgs = threadMessages(tid);
    const keys = [`threads/${tid}/meta.json`];
    for (const m of msgs) {
      keys.push(`threads/${tid}/msgs/${String(m.createdAt).padStart(15, '0')}-${m.id}.json`);
      if (m.fileKey) keys.push(m.fileKey);
      if (m.thumbKey) keys.push(m.thumbKey);
    }

    S.threads.delete(tid);
    S.messages.delete(tid);
    if (S.activeId === tid) S.activeId = null;
    document.body.dataset.mview = 'list';
    renderRail();
    renderEmpty();

    try {
      await S.client.deleteMany(keys);
      await syncFilesStats();
      saveLocalCache();
      renderAside();
      toast('已删除对话并清理云端文件');
    } catch (err) {
      toast('部分云端对象清理失败：' + err.message);
    }
  }

  function openThread(tid) {
    const meta = S.threads.get(tid);
    if (!meta) return;
    const wasList = document.body.dataset.mview !== 'detail';
    S.activeId = tid;
    S.readMap[tid] = Math.max(S.readMap[tid] || 0, meta.updatedAt || Date.now());
    saveJson(READ_KEY, S.readMap);
    document.body.dataset.mview = 'detail';
    if (wasList && window.matchMedia('(max-width:1023px)').matches) {
      try { history.pushState({ goatView: 'detail', tid }, ''); } catch {}
    }
    renderRail();
    renderStream();
    requestAnimationFrame(scrollBottom);
  }

  window.addEventListener('popstate', () => {
    if (!$('#lightbox').hidden) {
      $('#lightbox').hidden = true;
      $('#lbImg').src = '';
      return;
    }
    if (document.body.dataset.mview === 'detail') {
      document.body.dataset.mview = 'list';
    }
  });

  /* ============================== Rail & Search ============================== */
  function isUnread(t) {
    if (t.id === S.activeId) return false;
    const seen = S.readMap[t.id] || 0;
    return (t.updatedAt || 0) > seen && (t.msgCount || 0) > 0;
  }

  function threadRowHtml(t) {
    const pin = t.pinned ? `<span class="item-pin"><svg class="i xs"><use href="#i-pin"/></svg></span>` : '';
    const unread = isUnread(t) ? `<span class="unread-dot"></span>` : '';
    const fbadge = (t.fileCount || 0) > 0 ? `<span class="file-badge">${t.fileCount} 文件</span>` : '';
    return `<button class="item${t.id === S.activeId ? ' on' : ''}" data-id="${t.id}">
      <div class="item-top">
        ${pin}
        <span class="item-title">${esc(t.title)}</span>
        <span class="item-time">${fmtRailTime(t.updatedAt || t.createdAt)}</span>
      </div>
      <div class="item-bot">
        <span class="item-snip">${esc(t.preview || '空对话')}</span>
        ${fbadge}${unread}
      </div>
    </button>`;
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
      const msg = S.filter === 'archived' ? '没有已归档的对话'
        : S.filter === 'pinned' ? '没有置顶的对话'
        : S.filter === 'files' ? '还没有包含文件的对话'
        : '点上方「新建对话入口」开始';
      box.innerHTML = `<div style="padding:36px 14px;text-align:center;font-size:12px;color:var(--txt-3);line-height:1.9">${msg}</div>`;
      return;
    }

    const pinned = list.filter(t => t.pinned);
    const rest = list.filter(t => !t.pinned);
    let html = '';
    if (pinned.length) {
      html += `<div class="grp">已置顶</div>` + pinned.map(threadRowHtml).join('');
    }
    const groups = new Map();
    for (const t of rest) {
      const g = fmtDay(t.updatedAt || t.createdAt);
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(t);
    }
    for (const [g, arr] of groups) {
      html += `<div class="grp">${g}</div>` + arr.map(threadRowHtml).join('');
    }
    box.innerHTML = html;
    box.querySelectorAll('.item').forEach(b => b.onclick = () => openThread(b.dataset.id));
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
          hits.push({
            tid: t.id, mid: m.id, label: hay,
            sub: `${t.title}${m.fileSize ? ' · ' + fmtSize(m.fileSize) : ''}`,
            ts: m.createdAt
          });
        }
      }
    }
    hits.sort((a, b) => (b.ts || 0) - (a.ts || 0));

    if (!hits.length) {
      box.innerHTML = `<div style="padding:36px 14px;text-align:center;font-size:12px;color:var(--txt-3);line-height:1.9">没有找到「${esc(S.query)}」</div>`;
      return;
    }

    let html = `<div class="grp">${hits.length} 条本地秒搜结果</div>`;
    for (const h of hits.slice(0, 80)) {
      html += `<button class="item" data-id="${h.tid}" data-mid="${h.mid || ''}">
        <div class="item-top">
          <span class="item-title">${highlight(h.label, S.query)}</span>
          <span class="item-time">${fmtRailTime(h.ts)}</span>
        </div>
        <div class="item-bot"><span class="item-snip">${esc(h.sub)}</span></div>
      </button>`;
    }
    box.innerHTML = html;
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

  /* ============================== Stream Rendering ============================== */
  function devColorIdx(id) {
    let h = 0;
    for (let i = 0; i < (id || '').length; i++) h = (h * 31 + id.charCodeAt(i)) | 0;
    return Math.abs(h) % 5;
  }

  function devIconName(kind) {
    return kind === 'phone' ? 'phone' : kind === 'tablet' ? 'tablet' : 'laptop';
  }

  function mediaUrl(key, opts) {
    if (!key || !S.client) return '';
    return S.client.getSignedUrl(key, opts);
  }

  function renderMessage(m) {
    const mine = S.device && m.deviceId === S.device.id;
    const cls = `msg ${mine ? 'mine' : 'theirs'}`;
    const who = mine
      ? '<span class="dev">本机</span>'
      : `<span class="dev dev-${devColorIdx(m.deviceId)}"><svg class="i"><use href="#i-${devIconName(m.deviceKind)}"/></svg>${esc(m.deviceName || '其他设备')}</span>`;
    const meta = `<div class="msg-meta">${who}<span class="meta-time">${fmtClock(m.createdAt)}</span></div>`;

    if (m.type === 'text') {
      return `<div class="${cls}" data-mid="${m.id}">
        ${meta}
        <div class="bubble-wrap">
          <div class="bubble">${linkify(m.text)}</div>
          <button class="copy-btn" data-copy="${m.id}" title="复制文字"><svg class="i xs"><use href="#i-copy"/></svg></button>
        </div>
      </div>`;
    }

    const dlUrl = mediaUrl(m.fileKey, { downloadName: m.fileName });
    const inlineUrl = mediaUrl(m.fileKey);
    const thumbUrl = m.thumbKey ? mediaUrl(m.thumbKey) : inlineUrl;
    const ext = extOf(m.fileName);

    if (m.type === 'image' && IMG_RE.test(m.fileMime || '')) {
      return `<div class="${cls}" data-mid="${m.id}">
        ${meta}
        <div class="media">
          <div class="thumb" data-lightbox="${m.id}">
            <img src="${esc(thumbUrl)}" alt="${esc(m.fileName)}" loading="lazy">
            ${m.thumbKey ? '<div class="pill">缩略图 · 点看原图</div>' : ''}
          </div>
          <div class="mcap">
            <div class="mcap-txt">
              <div class="mname">${esc(m.fileName)}</div>
              <div class="mmeta"><span>${fmtSize(m.fileSize)}</span><span>${esc(ext)}</span></div>
            </div>
            <a class="fbtn" href="${esc(dlUrl)}" download="${esc(m.fileName)}" target="_blank" rel="noopener" title="下载原图">
              <svg class="i sm"><use href="#i-dl"/></svg>
            </a>
          </div>
        </div>
      </div>`;
    }

    if (m.type === 'video' && VID_RE.test(m.fileMime || '')) {
      return `<div class="${cls}" data-mid="${m.id}">
        ${meta}
        <div class="media">
          <div class="thumb">
            <video src="${esc(inlineUrl)}" controls preload="metadata" playsinline></video>
            <div class="pill">视频</div>
          </div>
          <div class="mcap">
            <div class="mcap-txt">
              <div class="mname">${esc(m.fileName)}</div>
              <div class="mmeta"><span>${fmtSize(m.fileSize)}</span><span>${esc(ext)}</span></div>
            </div>
            <a class="fbtn" href="${esc(dlUrl)}" download="${esc(m.fileName)}" target="_blank" rel="noopener" title="下载视频">
              <svg class="i sm"><use href="#i-dl"/></svg>
            </a>
          </div>
        </div>
      </div>`;
    }

    const col = COLOR[ext] || '#7f8894';
    return `<div class="${cls}" data-mid="${m.id}">
      ${meta}
      <div class="file">
        <div class="fico" style="--c:${col}">${esc(ext)}</div>
        <div class="fbody">
          <div class="fname">${esc(m.fileName)}</div>
          <div class="fmeta">${fmtSize(m.fileSize)}<span style="opacity:.4">·</span>点击下载</div>
        </div>
        <a class="fbtn" href="${esc(dlUrl)}" download="${esc(m.fileName)}" target="_blank" rel="noopener" title="下载文件">
          <svg class="i sm"><use href="#i-dl"/></svg>
        </a>
      </div>
    </div>`;
  }

  function renderUpload(up) {
    const ext = extOf(up.name);
    return `<div class="msg mine" data-up="${up.key}">
      <div class="msg-meta"><span class="dev">本机</span><span class="meta-time">${up.error ? '上传失败' : '云直传中'}</span></div>
      <div class="file">
        <div class="fico" style="--c:${COLOR[ext] || '#5b8cff'}">${esc(ext)}</div>
        <div class="fbody">
          <div class="fname">${esc(up.name)}</div>
          <div class="fmeta">${fmtSize(up.size)}</div>
          <div class="prog">
            <div class="bar"><div class="bar-fill" style="width:${up.pct}%"></div></div>
            <div class="up-text">${up.error ? esc(up.error) : `${up.stage || '上传中'} ${up.pct}%${up.speed ? ' · ' + up.speed : ''}`}</div>
          </div>
        </div>
      </div>
    </div>`;
  }

  function renderEmpty() {
    if (S.activeId) { $('#empty').hidden = true; return; }
    const has = S.threads.size > 0;
    $('#empty').hidden = false;
    $('#empty p').textContent = has ? '选择一个对话入口，或开一个新对话' : '像 Agent 一样管理你的跨设备传输';
    $('#empty span').textContent = has
      ? '每个主题独立一条消息流，手机/平板/电脑直连云端，关机也能收发。'
      : '每次传输开一个独立对话入口，互不干扰，随时搜索回访。';
    $('#mTitle').textContent = '选择或新建一个对话';
    $('#mMeta').textContent = '';
    $('#streamIn').innerHTML = '';
    $('#composer').hidden = true;
    $('#btnRename').hidden = true;
    $('#btnPin').hidden = true;
    $('#btnArchive').hidden = true;
    $('#btnDelete').hidden = true;
  }

  function renderStream() {
    if (!S.activeId || !S.threads.has(S.activeId)) return renderEmpty();
    const t = S.threads.get(S.activeId);
    const msgs = threadMessages(S.activeId);
    const bytes = msgs.reduce((n, m) => n + (m.fileSize || 0), 0);

    $('#mTitle').textContent = t.title;
    $('#mMeta').innerHTML = `${msgs.length} 条内容<span class="sep">·</span>${fmtSize(bytes)}${t.archived ? '<span class="sep">·</span>已归档' : ''}`;
    $('#aCreated').textContent = fmtDay(t.createdAt) + ' ' + fmtClock(t.createdAt);
    $('#aContent').textContent = msgs.length + ' 条';
    $('#aSize').textContent = fmtSize(bytes);

    $('#btnRename').hidden = false;
    $('#btnPin').hidden = false;
    $('#btnPin').classList.toggle('on', !!t.pinned);
    $('#btnArchive').hidden = false;
    $('#btnArchive').classList.toggle('on', !!t.archived);
    $('#btnDelete').hidden = false;
    $('#composer').hidden = false;
    $('#empty').hidden = true;

    let html = '';
    let lastDay = '';
    for (const m of msgs) {
      const day = fmtDay(m.createdAt);
      if (day !== lastDay) { html += `<div class="divider"><span>${day}</span></div>`; lastDay = day; }
      html += renderMessage(m);
    }
    const activeUps = S.uploads.filter(u => u.tid === S.activeId);
    html += activeUps.map(renderUpload).join('');

    $('#streamIn').innerHTML = html || `<div style="text-align:center;color:var(--txt-3);font-size:12.5px;padding:48px 0;line-height:1.95">
      这个对话还是空的<br><span style="opacity:.7">发一段文字、Ctrl+V 粘贴截图，或拖入任意文件</span></div>`;

    // Bind copy buttons & image lightboxes
    const msgMap = S.messages.get(S.activeId) || new Map();
    $('#streamIn').querySelectorAll('[data-copy]').forEach(btn => {
      btn.onclick = () => {
        const m = msgMap.get(btn.dataset.copy);
        if (m) copyText(m.text, '已复制文字');
      };
    });
    $('#streamIn').querySelectorAll('[data-lightbox]').forEach(el => {
      el.onclick = () => {
        const m = msgMap.get(el.dataset.lightbox);
        if (!m) return;
        const origUrl = mediaUrl(m.fileKey);
        const dlUrl = mediaUrl(m.fileKey, { downloadName: m.fileName });
        $('#lbName').textContent = `${m.fileName} (${fmtSize(m.fileSize)})`;
        $('#lbImg').src = origUrl;
        $('#lbDownload').href = dlUrl;
        $('#lbDownload').download = m.fileName;
        $('#lightbox').hidden = false;
      };
    });
  }

  function patchUpload(up) {
    const box = document.querySelector(`[data-up="${up.key}"]`);
    if (!box) return;
    const bar = box.querySelector('.bar-fill');
    const txt = box.querySelector('.up-text');
    if (bar) bar.style.width = up.pct + '%';
    if (txt) txt.textContent = up.error ? up.error : `${up.stage || '上传中'} ${up.pct}%${up.speed ? ' · ' + up.speed : ''}`;
  }

  function scrollBottom() {
    const el = $('#stream');
    el.scrollTop = el.scrollHeight;
  }

  /* ============================== Aside Rendering ============================== */
  function renderAside() {
    if (!S.cfg) return;
    $('#cMode').textContent = S.cfg.mode === 'demo' ? '本地试用 (IndexedDB)' : `腾讯云 COS (${S.cfg.region})`;
    $('#cHost').textContent = S.client ? S.client.host : '—';
    $('#cSync').textContent = S.lastSyncAt ? fmtClock(S.lastSyncAt) + ' 同步' : '同步中…';

    const devs = S.devices.length ? S.devices : (S.device ? [S.device] : []);
    $('#devCount').textContent = `(${devs.length}/5)`;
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
      const next = prompt('修改本机名称', S.device?.name || '');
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
      if (!confirm(`移除设备记录「${d?.name || id}」？\n（仅清理列表显示，不会删除已发文件）`)) return;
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
    const estCost = (gb * 0.10).toFixed(2);
    $('#storeUsed').innerHTML = fmtSize(totalBytes).replace(' ', '<small>').replace(/(GB|MB|KB|B)$/, '$1</small>');
    $('#storeCost').textContent = S.cfg.mode === 'demo' ? '本地免费' : `存储 ≈ ¥${estCost}/月`;
    $('#storeBar').style.width = Math.min(100, (gb / 50) * 100) + '%';
    $('#storeLegend').textContent = `${S.fileObjects.length} 个云文件 · 上行免费 · 50GB 基准`;

    if (S.device) {
      $('#meName').textContent = S.device.name;
      $('#meSub').textContent = S.cfg.mode === 'demo'
        ? '本地试用 · 未连云端'
        : `腾讯云直连 · ${devs.length} 台设备`;
    }
  }

  /* ============================== Send Text & Files ============================== */
  async function appendMessage(tid, msg, fileBytes = 0) {
    if (!S.messages.has(tid)) S.messages.set(tid, new Map());
    S.messages.get(tid).set(msg.id, msg);

    const meta = S.threads.get(tid);
    if (meta) {
      if (meta.autoTitle) {
        const rawTitle = msg.type === 'text' ? msg.text.replace(/\s+/g, ' ').trim() : (msg.fileName || meta.title);
        if (rawTitle) meta.title = rawTitle.slice(0, 18) + (rawTitle.length > 18 ? '…' : '');
        meta.autoTitle = false;
      }
      meta.updatedAt = msg.createdAt;
      meta.msgCount = S.messages.get(tid).size;
      meta.preview = msg.type === 'text' ? msg.text.replace(/\s+/g, ' ').slice(0, 48) : `[文件] ${msg.fileName}`;
      if (fileBytes > 0) {
        meta.fileCount = (meta.fileCount || 0) + 1;
        meta.totalBytes = (meta.totalBytes || 0) + fileBytes;
      }
      S.readMap[tid] = msg.createdAt;
      saveJson(READ_KEY, S.readMap);
    }

    renderRail();
    renderStream();
    requestAnimationFrame(scrollBottom);

    const msgKey = `threads/${tid}/msgs/${String(msg.createdAt).padStart(15, '0')}-${msg.id}.json`;
    await S.client.putJson(msgKey, msg);
    S.etagMap.set(msgKey, 'local_' + msg.id);
    if (meta) await S.client.putJson(`threads/${tid}/meta.json`, meta);
    saveLocalCache();
  }

  const ta = $('#ta');
  ta.addEventListener('input', () => {
    ta.style.height = 'auto';
    ta.style.height = Math.min(120, ta.scrollHeight) + 'px';
  });
  ta.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      sendText();
    }
  });
  $('#btnSend').onclick = sendText;

  async function sendText(overrideText) {
    const text = typeof overrideText === 'string' ? overrideText.trim() : ta.value.trim();
    if (!text) return;
    if (!S.activeId) await createThread();
    const tid = S.activeId;
    if (typeof overrideText !== 'string') { ta.value = ''; ta.style.height = 'auto'; }

    const msg = {
      id: 'm_' + randId(8),
      threadId: tid,
      type: 'text',
      text,
      deviceId: S.device.id,
      deviceName: S.device.name,
      deviceKind: S.device.kind,
      createdAt: Date.now()
    };
    try {
      await appendMessage(tid, msg);
    } catch (err) {
      if (typeof overrideText !== 'string') ta.value = text;
      toast('发送失败：' + err.message);
    }
  }

  let uploadSeq = 0;
  async function uploadFiles(files) {
    if (!files || !files.length) return;
    if (!S.activeId) await createThread();
    const tid = S.activeId;

    for (const file of files) {
      const up = { key: 'u_' + (++uploadSeq), tid, name: file.name || '未命名文件', size: file.size, pct: 0, speed: '', stage: '准备中', error: null };
      S.uploads.push(up);
      renderStream();
      requestAnimationFrame(scrollBottom);

      try {
        const fid = 'f_' + Date.now().toString(36) + '_' + randId(6);
        const fileKey = `files/${fid}`;
        const mime = file.type || 'application/octet-stream';
        const kind = IMG_RE.test(mime) ? 'image' : VID_RE.test(mime) ? 'video' : 'file';

        let thumbKey = null;
        if (kind === 'image') {
          up.stage = '生成缩略图';
          patchUpload(up);
          const thumb = await makeThumbnail(file);
          if (thumb) {
            thumbKey = `thumbs/${fid}.jpg`;
            await S.client.putBlob(thumbKey, thumb.blob, { contentType: 'image/jpeg' });
          }
        }

        up.stage = file.size > 5 * 1024 * 1024 ? '分片直传中' : '上传中';
        const started = performance.now();
        await S.client.putBlob(fileKey, file, {
          contentType: mime,
          onProgress: (loaded, total) => {
            up.pct = Math.min(99, Math.round((loaded / Math.max(1, total)) * 100));
            up.speed = fmtSpeed(loaded, performance.now() - started);
            patchUpload(up);
          }
        });
        up.pct = 100;
        patchUpload(up);

        const msg = {
          id: 'm_' + randId(8),
          threadId: tid,
          type: kind,
          fileKey,
          thumbKey,
          fileName: file.name || 'file',
          fileSize: file.size,
          fileMime: mime,
          deviceId: S.device.id,
          deviceName: S.device.name,
          deviceKind: S.device.kind,
          createdAt: Date.now()
        };

        S.uploads = S.uploads.filter(u => u !== up);
        await appendMessage(tid, msg, file.size);
        await syncFilesStats();
        renderAside();
      } catch (err) {
        up.error = err.message || '上传失败';
        patchUpload(up);
        toast('上传失败：' + up.error);
      }
    }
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
    if (files.length) {
      e.preventDefault();
      uploadFiles(files);
    }
  });

  $('#btnClip').onclick = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (!text.trim()) return toast('剪贴板里没有文字');
      await sendText(text);
      toast('已从剪贴板发送');
    } catch {
      toast('读取剪贴板失败（需 HTTPS 且授予权限）');
    }
  };

  $('#filePicker').addEventListener('change', (e) => {
    const files = [...(e.target.files || [])];
    e.target.value = '';
    if (files.length) uploadFiles(files);
  });
  $('#btnFile').onclick = () => { const p = $('#filePicker'); p.accept = ''; p.click(); };
  $('#btnImg').onclick = () => { const p = $('#filePicker'); p.accept = 'image/*,video/*'; p.click(); };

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
  document.addEventListener('drop', (e) => {
    if ($('#app').hidden) return;
    e.preventDefault();
    dragDepth = 0;
    $('#drop').classList.remove('on');
    if (e.dataTransfer?.files?.length) uploadFiles([...e.dataTransfer.files]);
  });

  /* ============================== UI Controls ============================== */
  $('#btnNew').onclick = () => createThread();
  $('#btnNew2').onclick = () => createThread();
  $('#btnBack').onclick = () => { document.body.dataset.mview = 'list'; };
  $('#btnSync').onclick = () => syncAll({ quiet: false, includeStats: true });

  $('#q').addEventListener('input', (e) => {
    S.query = e.target.value.trim();
    renderRail();
  });

  $('#filters').querySelectorAll('.chip').forEach(c => c.onclick = () => {
    S.filter = c.dataset.f;
    $('#filters').querySelectorAll('.chip').forEach(x => x.classList.toggle('on', x === c));
    renderRail();
  });

  $('#btnRename').onclick = () => {
    if (!S.activeId) return;
    const t = S.threads.get(S.activeId);
    const next = prompt('修改对话名称', t?.title || '');
    if (next && next.trim()) updateThreadMeta(S.activeId, { title: next.trim(), autoTitle: false });
  };
  $('#mTitle').onclick = () => { if (S.activeId) $('#btnRename').click(); };

  $('#btnPin').onclick = () => {
    if (!S.activeId) return;
    const t = S.threads.get(S.activeId);
    updateThreadMeta(S.activeId, { pinned: !t.pinned });
    toast(!t.pinned ? '已置顶' : '已取消置顶');
  };

  $('#btnArchive').onclick = () => {
    if (!S.activeId) return;
    const t = S.threads.get(S.activeId);
    updateThreadMeta(S.activeId, { archived: !t.archived });
    toast(!t.archived ? '已归档' : '已恢复到全部');
  };

  $('#btnDelete').onclick = () => { if (S.activeId) deleteThread(S.activeId); };

  // Mobile aside drawer
  function toggleAside(open) {
    $('#aside').classList.toggle('open', open);
    $('#asideMask').hidden = !open;
  }
  $('#btnMobileInfo').onclick = () => toggleAside(true);
  $('#btnHeadInfo').onclick = () => toggleAside(true);
  $('#btnCloseAside').onclick = () => toggleAside(false);
  $('#asideMask').onclick = () => toggleAside(false);
  $('#btnMeBar').onclick = (e) => {
    if (e.target.closest('#btnPairOpen')) return;
    if (window.matchMedia('(max-width:1200px)').matches) toggleAside(true);
  };

  // Lightbox
  $('#lbClose').onclick = () => { $('#lightbox').hidden = true; $('#lbImg').src = ''; };
  $('#lightbox').onclick = (e) => { if (e.target === $('#lightbox') || e.target.classList.contains('lb-body')) { $('#lightbox').hidden = true; $('#lbImg').src = ''; } };

  // Switch space
  $('#btnSwitchSpace').onclick = () => {
    toggleAside(false);
    showSetup();
  };

  /* ============================== Pairing Modal & QR Scanner ============================== */
  function openPairModal() {
    if (!S.cfg || S.cfg.mode !== 'cos') {
      return toast('当前是本地试用模式，接入腾讯云 COS 后可生成跨设备二维码');
    }
    $('#genPass').value = '';
    $('#genOutBox').hidden = true;
    $('#genCodeOut').value = '';
    try {
      const qrUrl = encodeDirectQrUrl(S.cfg);
      window.GoatQR.drawToCanvas($('#qrCanvas'), qrUrl, { size: 248, margin: 4 });
    } catch (err) {
      toast('二维码生成失败：' + err.message);
    }
    $('#pairModal').hidden = false;
  }
  $('#btnPairOpen').onclick = openPairModal;
  $('#btnPairAside').onclick = () => { toggleAside(false); openPairModal(); };
  $('#btnPairClose').onclick = () => { $('#pairModal').hidden = true; };
  $('#pairModal').onclick = (e) => { if (e.target === $('#pairModal')) $('#pairModal').hidden = true; };

  $('#btnGenCode').onclick = async () => {
    const pass = $('#genPass').value.trim();
    if (pass.length < 4) return toast('请设至少 4 位临时配对口令');
    try {
      const code = await encodePairingCode({
        bucket: S.cfg.bucket,
        region: S.cfg.region,
        secretId: S.cfg.secretId,
        secretKey: S.cfg.secretKey,
        prefix: S.cfg.prefix || 'goat/'
      }, pass);
      $('#genCodeOut').value = code;
      $('#genOutBox').hidden = false;
      toast('加密配对码已生成');
    } catch (err) {
      toast(err.message);
    }
  };

  $('#btnCopyCode').onclick = () => copyText($('#genCodeOut').value, '已复制配对码');

  // Camera + Photo QR Scanner
  let scanStream = null;
  let scanRaf = 0;

  function stopScanner() {
    cancelAnimationFrame(scanRaf);
    scanRaf = 0;
    if (scanStream) {
      scanStream.getTracks().forEach(t => t.stop());
      scanStream = null;
    }
    const v = $('#scanVideo');
    if (v) v.srcObject = null;
    $('#scanModal').hidden = true;
  }

  async function handleQrDetected(rawValue) {
    stopScanner();
    $('#setupErr').textContent = '';
    try {
      const direct = tryDecodeDirectPayload(rawValue);
      if (direct) {
        toast('识别成功，正在自动接入…');
        await connectFromScannedOrPasted(rawValue, '', $('#pairDeviceIn').value);
      } else {
        $('#pairCodeIn').value = rawValue;
        toast('已识别配对码，请输入配对口令后点击接入');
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
      toast('当前环境无法调用镜头，请点「从相册选二维码图片」或用系统相机扫屏幕');
      return;
    }
    try {
      const detector = hasNative ? new window.BarcodeDetector({ formats: ['qr_code'] }) : null;
      const offCanvas = document.createElement('canvas');
      scanStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
        audio: false
      });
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
            if (found) {
              await handleQrDetected(found);
              return;
            }
          } catch {}
        }
        scanRaf = requestAnimationFrame(tick);
      };
      scanRaf = requestAnimationFrame(tick);
    } catch (err) {
      stopScanner();
      $('#setupErr').textContent = '无法打开相机（请允许相机权限，或点「从相册选二维码图片」）';
    }
  }

  async function scanQrFromPhotoFile(file) {
    if (!file) return;
    try {
      const bmp = await createImageBitmap(file);
      let found = null;
      if ('BarcodeDetector' in window) {
        try {
          const detector = new window.BarcodeDetector({ formats: ['qr_code'] });
          const codes = await detector.detect(bmp);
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
      if (!found) {
        return toast('图片里没有识别到二维码');
      }
      await handleQrDetected(found);
    } catch (err) {
      toast('识码失败：' + (err.message || '请重试'));
    }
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
    $('#btnInstallRail').hidden = false;
    $('#btnInstallNow').hidden = false;
  });

  function openInstallModal() {
    $('#installModal').hidden = false;
    $('#btnInstallNow').hidden = !S.deferredPrompt;
  }
  $('#btnInstallRail').onclick = openInstallModal;
  $('#btnInstallAside').onclick = () => { toggleAside(false); openInstallModal(); };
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

  async function checkSharedInbox() {
    const params = new URLSearchParams(location.search);
    if (params.get('shared') !== '1') return;
    history.replaceState(null, '', './');
    try {
      const payload = await new Promise((resolve) => {
        const req = indexedDB.open('transfer_goat_share_inbox', 1);
        req.onupgradeneeded = () => {
          if (!req.result.objectStoreNames.contains('inbox')) req.result.createObjectStore('inbox', { keyPath: 'id' });
        };
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction('inbox', 'readwrite');
          const store = tx.objectStore('inbox');
          const g = store.get('latest');
          g.onsuccess = () => {
            const val = g.result;
            if (val) store.delete('latest');
            resolve(val || null);
          };
          g.onerror = () => resolve(null);
        };
        req.onerror = () => resolve(null);
      });
      if (!payload) return;
      if (!S.activeId) await createThread('来自系统分享');
      if (payload.text) await sendText(payload.text);
      if (payload.files && payload.files.length) await uploadFiles(payload.files);
      toast('已接收系统分享内容');
    } catch {}
  }

  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      $('#pairModal').hidden = true;
      $('#installModal').hidden = true;
      $('#lightbox').hidden = true;
      stopScanner();
      toggleAside(false);
    }
  });

  /* ============================== Start ============================== */
  (async function init() {
    // 1-scan auto-join via URL fragment #q=... (never transmitted to GitHub server)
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
        showSetup('扫码接入失败：' + (err.message || '请确认 COS 跨域已配置'));
        return;
      }
    }

    const saved = loadJson(CFG_KEY, null);
    if (saved && (saved.mode === 'demo' || (saved.mode === 'cos' && saved.bucket && saved.secretId && saved.secretKey))) {
      try {
        await bootWithConfig(saved);
      } catch (err) {
        showSetup('上次配置连接失败：' + err.message);
      }
    } else {
      showSetup();
    }
  })();
})();
