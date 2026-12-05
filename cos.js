'use strict';

/**
 * Transfer GOAT Cloud Storage Engine
 * - Native Tencent Cloud COS V5 XML API client (zero dependencies)
 * - Pure-JS SHA-1 / HMAC-SHA1 fallback so it works on both HTTPS and LAN HTTP
 * - Multipart upload (8MB/part, retry), presigned URLs (Range-friendly), batch delete
 * - Local IndexedDB Demo Engine so user can test the full App before configuring COS
 * - WebCrypto PBKDF2 + AES-GCM device pairing code encoder/decoder
 */
(function (global) {
  const CHUNK_SIZE = 8 * 1024 * 1024; // 8 MB per multipart chunk
  const MULTIPART_THRESHOLD = 5 * 1024 * 1024; // > 5 MB uses multipart

  /* ===================== Pure-JS SHA-1 & HMAC-SHA1 ===================== */
  function utf8Bytes(str) {
    return new TextEncoder().encode(String(str));
  }

  function bytesToHex(bytes) {
    let out = '';
    for (let i = 0; i < bytes.length; i++) {
      out += bytes[i].toString(16).padStart(2, '0');
    }
    return out;
  }

  function sha1Bytes(input) {
    const data = input instanceof Uint8Array ? input : utf8Bytes(input);
    const len = data.length;
    const bitLen = len * 8;
    const padLen = ((len + 9 + 63) & ~63);
    const buf = new Uint8Array(padLen);
    buf.set(data);
    buf[len] = 0x80;
    const view = new DataView(buf.buffer);
    view.setUint32(padLen - 8, Math.floor(bitLen / 0x100000000), false);
    view.setUint32(padLen - 4, bitLen >>> 0, false);

    let h0 = 0x67452301;
    let h1 = 0xefcdab89;
    let h2 = 0x98badcfe;
    let h3 = 0x10325476;
    let h4 = 0xc3d2e1f0;
    const w = new Int32Array(80);

    for (let offset = 0; offset < padLen; offset += 64) {
      for (let i = 0; i < 16; i++) w[i] = view.getInt32(offset + i * 4, false);
      for (let i = 16; i < 80; i++) {
        const v = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16];
        w[i] = (v << 1) | (v >>> 31);
      }
      let a = h0, b = h1, c = h2, d = h3, e = h4;
      for (let i = 0; i < 80; i++) {
        let f, k;
        if (i < 20) { f = (b & c) | ((~b) & d); k = 0x5a827999; }
        else if (i < 40) { f = b ^ c ^ d; k = 0x6ed9eba1; }
        else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdc; }
        else { f = b ^ c ^ d; k = 0xca62c1d6; }
        const t = (((a << 5) | (a >>> 27)) + f + e + k + w[i]) | 0;
        e = d; d = c; c = (b << 30) | (b >>> 2); b = a; a = t;
      }
      h0 = (h0 + a) | 0;
      h1 = (h1 + b) | 0;
      h2 = (h2 + c) | 0;
      h3 = (h3 + d) | 0;
      h4 = (h4 + e) | 0;
    }

    const out = new Uint8Array(20);
    const ov = new DataView(out.buffer);
    ov.setInt32(0, h0, false);
    ov.setInt32(4, h1, false);
    ov.setInt32(8, h2, false);
    ov.setInt32(12, h3, false);
    ov.setInt32(16, h4, false);
    return out;
  }

  function sha1Hex(str) {
    return bytesToHex(sha1Bytes(str));
  }

  function hmacSha1Hex(key, msg) {
    let kb = key instanceof Uint8Array ? key : utf8Bytes(key);
    if (kb.length > 64) kb = sha1Bytes(kb);
    const kPad = new Uint8Array(64);
    kPad.set(kb);
    const ipad = new Uint8Array(64);
    const opad = new Uint8Array(64);
    for (let i = 0; i < 64; i++) {
      ipad[i] = kPad[i] ^ 0x36;
      opad[i] = kPad[i] ^ 0x5c;
    }
    const mb = msg instanceof Uint8Array ? msg : utf8Bytes(msg);
    const inner = new Uint8Array(64 + mb.length);
    inner.set(ipad);
    inner.set(mb, 64);
    const innerHash = sha1Bytes(inner);

    const outer = new Uint8Array(64 + 20);
    outer.set(opad);
    outer.set(innerHash, 64);
    return bytesToHex(sha1Bytes(outer));
  }

  /* ===================== COS V5 Signature Helpers ===================== */
  function camSafeUrlEncode(str) {
    return encodeURIComponent(String(str == null ? '' : str))
      .replace(/!/g, '%21')
      .replace(/'/g, '%27')
      .replace(/\(/g, '%28')
      .replace(/\)/g, '%29')
      .replace(/\*/g, '%2A');
  }

  function encodePathKey(key) {
    return '/' + String(key || '').replace(/^\/+/, '').split('/').map(camSafeUrlEncode).join('/');
  }

  function canonicalizeMap(obj, lowercaseKey) {
    const entries = [];
    for (const [k, v] of Object.entries(obj || {})) {
      if (v === undefined || v === null) continue;
      const nk = camSafeUrlEncode(lowercaseKey ? k.toLowerCase() : k);
      entries.push([nk, camSafeUrlEncode(String(v))]);
    }
    entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    return {
      list: entries.map(e => e[0]).join(';'),
      str: entries.map(e => `${e[0]}=${e[1]}`).join('&')
    };
  }

  function buildCosAuth({ secretId, secretKey, method, pathname, query, headers, expires = 1800 }) {
    const now = Math.floor(Date.now() / 1000);
    const keyTime = `${now - 60};${now + expires}`;
    const signKey = hmacSha1Hex(secretKey, keyTime);

    const normQuery = canonicalizeMap(query, true);
    const normHeaders = canonicalizeMap(headers, true);
    const httpString = `${method.toLowerCase()}\n${pathname}\n${normQuery.str}\n${normHeaders.str}\n`;
    const stringToSign = `sha1\n${keyTime}\n${sha1Hex(httpString)}\n`;
    const signature = hmacSha1Hex(signKey, stringToSign);

    const params = {
      'q-sign-algorithm': 'sha1',
      'q-ak': secretId,
      'q-sign-time': keyTime,
      'q-key-time': keyTime,
      'q-header-list': normHeaders.list,
      'q-url-param-list': normQuery.list,
      'q-signature': signature
    };
    const headerValue = Object.entries(params).map(([k, v]) => `${k}=${v}`).join('&');
    return { headerValue, params };
  }

  function buildQueryString(query) {
    const parts = [];
    for (const [k, v] of Object.entries(query || {})) {
      if (v === undefined || v === null) continue;
      if (v === '') parts.push(camSafeUrlEncode(k));
      else parts.push(`${camSafeUrlEncode(k)}=${camSafeUrlEncode(v)}`);
    }
    return parts.join('&');
  }

  function parseXmlText(xmlText, tag) {
    const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
    const el = doc.getElementsByTagName(tag)[0];
    return el ? el.textContent : '';
  }

  function xmlEsc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  /* ===================== Tencent COS Client ===================== */
  class CosClient {
    constructor(cfg) {
      this.mode = 'cos';
      this.bucket = String(cfg.bucket || '').trim();
      this.region = String(cfg.region || '').trim();
      this.secretId = String(cfg.secretId || '').trim();
      this.secretKey = String(cfg.secretKey || '').trim();
      this.prefix = String(cfg.prefix || 'goat/').replace(/^\/+/, '').replace(/\/?$/, '/');
      this.host = `${this.bucket}.cos.${this.region}.myqcloud.com`;
      this.origin = `https://${this.host}`;
    }

    fullKey(relKey) {
      return this.prefix + String(relKey || '').replace(/^\/+/, '');
    }

    stripPrefix(key) {
      return key.startsWith(this.prefix) ? key.slice(this.prefix.length) : key;
    }

    async request(method, relKey, { query = {}, headers = {}, body = null, rawKey = false, responseType = 'text' } = {}) {
      const key = rawKey ? relKey : (relKey ? this.fullKey(relKey) : '');
      const pathname = key ? '/' + key.replace(/^\/+/, '') : '/';
      const signHeaders = { host: this.host };
      for (const [k, v] of Object.entries(headers)) {
        const lk = k.toLowerCase();
        if (lk === 'content-type' || lk === 'content-md5' || lk.startsWith('x-cos-')) {
          signHeaders[lk] = v;
        }
      }
      const { headerValue } = buildCosAuth({
        secretId: this.secretId,
        secretKey: this.secretKey,
        method,
        pathname,
        query,
        headers: signHeaders
      });

      const qs = buildQueryString(query);
      const url = this.origin + encodePathKey(key) + (qs ? '?' + qs : '');
      const fetchHeaders = Object.assign({}, headers, { Authorization: headerValue });

      const res = await fetch(url, {
        method: method.toUpperCase(),
        headers: fetchHeaders,
        body,
        mode: 'cors',
        cache: 'no-store'
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        const code = parseXmlText(errText, 'Code');
        const msg = parseXmlText(errText, 'Message');
        const err = new Error(code ? `COS ${code}: ${msg}` : `COS HTTP ${res.status}`);
        err.status = res.status;
        err.code = code;
        throw err;
      }

      if (responseType === 'response') return res;
      if (responseType === 'json') return res.json();
      if (responseType === 'blob') return res.blob();
      return res.text();
    }

    async testConnection() {
      await this.list('', { maxKeys: 1 });
      return true;
    }

    async list(relPrefix = '', { marker = '', maxKeys = 1000 } = {}) {
      const prefix = this.fullKey(relPrefix);
      const items = [];
      let nextMarker = marker;
      let truncated = true;
      let safety = 0;

      while (truncated && safety++ < 20) {
        const query = { prefix, 'max-keys': String(maxKeys) };
        if (nextMarker) query.marker = nextMarker;
        const xml = await this.request('GET', '', { query, rawKey: true });
        const doc = new DOMParser().parseFromString(xml, 'application/xml');
        const contents = doc.getElementsByTagName('Contents');
        for (let i = 0; i < contents.length; i++) {
          const c = contents[i];
          const k = c.getElementsByTagName('Key')[0]?.textContent || '';
          const size = Number(c.getElementsByTagName('Size')[0]?.textContent || 0);
          const lastModified = c.getElementsByTagName('LastModified')[0]?.textContent || '';
          const etag = c.getElementsByTagName('ETag')[0]?.textContent || '';
          items.push({
            key: this.stripPrefix(k),
            fullKey: k,
            size,
            lastModified: Date.parse(lastModified) || 0,
            etag
          });
        }
        const isTrunc = doc.getElementsByTagName('IsTruncated')[0]?.textContent === 'true';
        truncated = isTrunc && maxKeys >= 1000;
        if (truncated) {
          nextMarker = doc.getElementsByTagName('NextMarker')[0]?.textContent || (items.length ? items[items.length - 1].fullKey : '');
          if (!nextMarker) break;
        }
      }
      return items;
    }

    async getJson(relKey) {
      try {
        return await this.request('GET', relKey, { responseType: 'json' });
      } catch (e) {
        if (e.status === 404) return null;
        throw e;
      }
    }

    async putJson(relKey, obj) {
      const body = JSON.stringify(obj);
      await this.request('PUT', relKey, {
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body
      });
    }

    async deleteObject(relKey) {
      try {
        await this.request('DELETE', relKey);
      } catch (e) {
        if (e.status !== 404) throw e;
      }
    }

    async deleteMany(relKeys) {
      const unique = [...new Set(relKeys.filter(Boolean))];
      for (const k of unique) {
        await this.deleteObject(k);
      }
    }

    /**
     * Upload Blob/File with progress callback. Uses XHR for smooth upload progress events,
     * and COS native Multipart Upload for files > 5 MB.
     */
    async putBlob(relKey, blob, { contentType, onProgress } = {}) {
      const ct = contentType || blob.type || 'application/octet-stream';
      if (blob.size <= MULTIPART_THRESHOLD) {
        await this._xhrPut(relKey, blob, { query: {}, contentType: ct, onProgress });
        return;
      }
      await this._multipartUpload(relKey, blob, { contentType: ct, onProgress });
    }

    _xhrPut(relKey, blob, { query = {}, contentType, onProgress }) {
      return new Promise((resolve, reject) => {
        const key = this.fullKey(relKey);
        const pathname = '/' + key.replace(/^\/+/, '');
        const headers = { host: this.host };
        if (contentType) headers['content-type'] = contentType;
        const { headerValue } = buildCosAuth({
          secretId: this.secretId,
          secretKey: this.secretKey,
          method: 'PUT',
          pathname,
          query,
          headers,
          expires: 3600
        });
        const qs = buildQueryString(query);
        const url = this.origin + encodePathKey(key) + (qs ? '?' + qs : '');

        const xhr = new XMLHttpRequest();
        xhr.open('PUT', url, true);
        xhr.setRequestHeader('Authorization', headerValue);
        if (contentType) xhr.setRequestHeader('Content-Type', contentType);
        if (onProgress) {
          xhr.upload.onprogress = (ev) => {
            if (ev.lengthComputable) onProgress(ev.loaded, ev.total);
          };
        }
        xhr.onload = () => {
          if (xhr.status >= 200 && xhr.status < 300) {
            const etag = xhr.getResponseHeader('ETag') || xhr.getResponseHeader('etag') || '';
            resolve({ etag });
          } else {
            const code = parseXmlText(xhr.responseText || '', 'Code');
            const msg = parseXmlText(xhr.responseText || '', 'Message');
            reject(new Error(code ? `COS ${code}: ${msg}` : `上传失败 HTTP ${xhr.status}`));
          }
        };
        xhr.onerror = () => reject(new Error('网络错误或 CORS 拦截（请检查 COS 跨域配置）'));
        xhr.send(blob);
      });
    }

    async _multipartUpload(relKey, file, { contentType, onProgress }) {
      const initXml = await this.request('POST', relKey, {
        query: { uploads: '' },
        headers: { 'Content-Type': contentType }
      });
      const uploadId = parseXmlText(initXml, 'UploadId');
      if (!uploadId) throw new Error('COS 初始化分片上传失败（无 UploadId）');

      const totalParts = Math.ceil(file.size / CHUNK_SIZE);
      const parts = [];
      let completedBytes = 0;

      try {
        for (let partNumber = 1; partNumber <= totalParts; partNumber++) {
          const start = (partNumber - 1) * CHUNK_SIZE;
          const end = Math.min(file.size, start + CHUNK_SIZE);
          const slice = file.slice(start, end);

          let res = null;
          let lastErr = null;
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              res = await this._xhrPut(relKey, slice, {
                query: { partNumber: String(partNumber), uploadId },
                onProgress: (loaded) => {
                  if (onProgress) onProgress(completedBytes + loaded, file.size);
                }
              });
              break;
            } catch (err) {
              lastErr = err;
              await new Promise(r => setTimeout(r, 500 * (attempt + 1)));
            }
          }
          if (!res) throw lastErr || new Error(`分片 ${partNumber} 上传失败`);
          if (!res.etag) {
            throw new Error('未读取到 ETag：请在 COS 跨域 CORS 中将 Expose-Headers 加上 ETag');
          }
          parts.push({ partNumber, etag: res.etag });
          completedBytes = end;
          if (onProgress) onProgress(completedBytes, file.size);
        }

        const bodyXml = '<CompleteMultipartUpload>' +
          parts.map(p => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${xmlEsc(p.etag)}</ETag></Part>`).join('') +
          '</CompleteMultipartUpload>';

        await this.request('POST', relKey, {
          query: { uploadId },
          headers: { 'Content-Type': 'application/xml' },
          body: bodyXml
        });
      } catch (err) {
        // Best-effort abort so incomplete parts don't keep costing storage
        this.request('DELETE', relKey, { query: { uploadId } }).catch(() => {});
        throw err;
      }
    }

    /**
     * Presigned GET URL for <img>, <video> (Range supported because only `host` is signed!), and file downloads.
     */
    getSignedUrl(relKey, { expires = 3600, downloadName = null } = {}) {
      const key = this.fullKey(relKey);
      const pathname = '/' + key.replace(/^\/+/, '');
      const query = {};
      if (downloadName) {
        const safe = encodeURIComponent(downloadName);
        query['response-content-disposition'] = `attachment; filename*=UTF-8''${safe}`;
      }
      const { params } = buildCosAuth({
        secretId: this.secretId,
        secretKey: this.secretKey,
        method: 'GET',
        pathname,
        query,
        headers: { host: this.host },
        expires
      });
      const allParams = Object.assign({}, query, params);
      const qs = Object.entries(allParams)
        .map(([k, v]) => `${camSafeUrlEncode(k)}=${camSafeUrlEncode(v)}`)
        .join('&');
      return `${this.origin}${encodePathKey(key)}?${qs}`;
    }
  }

  /* ===================== Local IndexedDB Demo Client ===================== */
  class LocalDemoClient {
    constructor() {
      this.mode = 'demo';
      this.host = '本地演示空间 (IndexedDB)';
      this.dbPromise = null;
      this.blobUrls = new Map();
    }

    _db() {
      if (this.dbPromise) return this.dbPromise;
      this.dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open('transfer_goat_cloud_demo_v1', 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains('objects')) {
            db.createObjectStore('objects', { keyPath: 'key' });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      return this.dbPromise;
    }

    async testConnection() { return true; }

    async list(relPrefix = '') {
      const db = await this._db();
      return new Promise((resolve, reject) => {
        const tx = db.transaction('objects', 'readonly');
        const req = tx.objectStore('objects').getAll();
        req.onsuccess = () => {
          const out = (req.result || [])
            .filter(o => o.key.startsWith(relPrefix))
            .map(o => ({ key: o.key, fullKey: o.key, size: o.size || 0, lastModified: o.lastModified || 0, etag: String(o.lastModified || 0) }))
            .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
          resolve(out);
        };
        req.onerror = () => reject(req.error);
      });
    }

    async getJson(relKey) {
      const db = await this._db();
      return new Promise((resolve, reject) => {
        const tx = db.transaction('objects', 'readonly');
        const req = tx.objectStore('objects').get(relKey);
        req.onsuccess = () => resolve(req.result ? JSON.parse(req.result.text) : null);
        req.onerror = () => reject(req.error);
      });
    }

    async putJson(relKey, obj) {
      const db = await this._db();
      const text = JSON.stringify(obj);
      return new Promise((resolve, reject) => {
        const tx = db.transaction('objects', 'readwrite');
        tx.objectStore('objects').put({ key: relKey, text, size: text.length, lastModified: Date.now() });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    }

    async putBlob(relKey, blob, { onProgress } = {}) {
      const db = await this._db();
      if (onProgress) onProgress(Math.round(blob.size * 0.4), blob.size);
      await new Promise((resolve, reject) => {
        const tx = db.transaction('objects', 'readwrite');
        tx.objectStore('objects').put({ key: relKey, blob, size: blob.size, lastModified: Date.now() });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      if (onProgress) onProgress(blob.size, blob.size);
      const url = URL.createObjectURL(blob);
      const old = this.blobUrls.get(relKey);
      if (old) URL.revokeObjectURL(old);
      this.blobUrls.set(relKey, url);
    }

    async deleteObject(relKey) {
      const db = await this._db();
      const old = this.blobUrls.get(relKey);
      if (old) { URL.revokeObjectURL(old); this.blobUrls.delete(relKey); }
      return new Promise((resolve, reject) => {
        const tx = db.transaction('objects', 'readwrite');
        tx.objectStore('objects').delete(relKey);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    }

    async deleteMany(relKeys) {
      for (const k of relKeys) await this.deleteObject(k);
    }

    async resolveBlobUrl(relKey) {
      if (this.blobUrls.has(relKey)) return this.blobUrls.get(relKey);
      const db = await this._db();
      return new Promise((resolve) => {
        const tx = db.transaction('objects', 'readonly');
        const req = tx.objectStore('objects').get(relKey);
        req.onsuccess = () => {
          if (req.result && req.result.blob) {
            const url = URL.createObjectURL(req.result.blob);
            this.blobUrls.set(relKey, url);
            resolve(url);
          } else resolve('');
        };
        req.onerror = () => resolve('');
      });
    }

    getSignedUrl(relKey) {
      return this.blobUrls.get(relKey) || '';
    }
  }

  /* ===================== AES-GCM Device Pairing Code ===================== */
  function toBase64Url(bytes) {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function fromBase64Url(str) {
    const pad = str.length % 4 ? '='.repeat(4 - (str.length % 4)) : '';
    const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/') + pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  async function deriveAesKey(passphrase, salt) {
    if (!crypto || !crypto.subtle) {
      throw new Error('加密配对码需要 HTTPS 或 localhost 安全上下文');
    }
    const baseKey = await crypto.subtle.importKey('raw', utf8Bytes(passphrase), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }

  async function encodePairingCode(configObj, passphrase) {
    const salt = crypto.getRandomValues(new Uint8Array(12));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await deriveAesKey(passphrase, salt);
    const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, utf8Bytes(JSON.stringify(configObj))));
    const packed = new Uint8Array(24 + cipher.length);
    packed.set(salt, 0);
    packed.set(iv, 12);
    packed.set(cipher, 24);
    return 'GOAT1:' + toBase64Url(packed);
  }

  async function decodePairingCode(code, passphrase) {
    const raw = String(code || '').trim();
    if (!raw.startsWith('GOAT1:')) throw new Error('配对码格式不正确（应以 GOAT1: 开头）');
    const packed = fromBase64Url(raw.slice(6));
    if (packed.length < 40) throw new Error('配对码已损坏');
    const salt = packed.slice(0, 12);
    const iv = packed.slice(12, 24);
    const cipher = packed.slice(24);
    const key = await deriveAesKey(passphrase, salt);
    try {
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher);
      return JSON.parse(new TextDecoder().decode(plain));
    } catch {
      throw new Error('配对口令错误或配对码无效');
    }
  }

  global.GoatCloud = {
    CosClient,
    LocalDemoClient,
    encodePairingCode,
    decodePairingCode,
    _internal: { sha1Hex, hmacSha1Hex, buildCosAuth, camSafeUrlEncode }
  };
})(window);
