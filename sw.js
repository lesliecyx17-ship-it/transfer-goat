'use strict';

const CACHE_NAME = 'transfer-goat-cloud-v30';
const SHELL_ASSETS = [
  './',
  './index.html',
  './tokens.css',
  './app.css',
  './qr.js',
  './jsqr.js',
  './cos.js',
  './doc-preview.js',
  './app.js',
  './manifest.json',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(SHELL_ASSETS).catch(() => {}))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function saveSharedPayload(payload) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('transfer_goat_share_inbox', 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('inbox')) db.createObjectStore('inbox', { keyPath: 'id' });
    };
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction('inbox', 'readwrite');
      tx.objectStore('inbox').put(Object.assign({ id: 'latest', ts: Date.now() }, payload));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    };
    req.onerror = () => reject(req.error);
  });
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // Never touch cross-origin requests (e.g., Tencent COS *.myqcloud.com)
  if (url.origin !== self.location.origin) return;

  // Handle Android PWA Web Share Target POST
  if (event.request.method === 'POST' && url.pathname.endsWith('/share-target')) {
    event.respondWith((async () => {
      try {
        const form = await event.request.formData();
        const textParts = [form.get('title'), form.get('text'), form.get('url')]
          .map(v => (typeof v === 'string' ? v.trim() : ''))
          .filter(Boolean);
        const files = form.getAll('files').filter(f => f && typeof f.arrayBuffer === 'function' && f.size > 0);
        await saveSharedPayload({ text: textParts.join('\n'), files });
      } catch {}
      return Response.redirect('./?shared=1', 303);
    })());
    return;
  }

  if (event.request.method !== 'GET') return;

  // Network-first for app shell so GitHub Pages updates apply immediately, fallback to cache offline
  event.respondWith(
    fetch(event.request)
      .then((res) => {
        if (res && res.ok && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE_NAME).then(c => c.put(event.request, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(event.request).then(m => m || caches.match('./index.html')))
  );
});
