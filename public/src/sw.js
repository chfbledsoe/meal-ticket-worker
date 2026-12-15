// Keeps the staff app and guest ticket page loading when the signal is weak.
// Network first, so updates always win; the cache is only a fallback. Never touches /api.
const CACHE = 'lj-v2';
const SHELL = ['/', '/app.css', '/app.js', '/decide.js', '/claim', '/vendor/jsqr.js', '/vendor/qrcode.js', '/manifest.webmanifest', '/icon-192.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).catch(() => {})); self.skipWaiting(); });
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  const isTicketPage = /^\/(g|t)\/[A-Za-z0-9]+\/?$/.test(url.pathname);
  e.respondWith((async () => {
    try {
      const r = await fetch(req);
      if (r.ok && !isTicketPage) { const c = await caches.open(CACHE); c.put(req, r.clone()); }
      return r;
    } catch (err) {
      const hit = await caches.match(isTicketPage ? '/claim' : req, { ignoreSearch: true });
      if (hit) return hit;
      if (req.mode === 'navigate') { const idx = await caches.match('/'); if (idx) return idx; }
      throw err;
    }
  })());
});
