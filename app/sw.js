/* Stromo Table service worker: keeps the app and its art on the device so it works with no signal.
 * 20261205-11c384ec changes with every build (tools/build_webapp.py); a new build installs in the background and the page
 * offers "Update" (never in the middle of a game).
 */
const CACHE = 'stromo-table-20261205-11c384ec';
const PRECACHE = [
 "./",
 "index.html",
 "app.css",
 "app.js",
 "manifest.webmanifest",
 "data/library.json",
 "icons/icon-192.png",
 "icons/icon-512.png",
 "icons/apple-touch-icon.png",
 "data/p/alex-p.webp",
 "data/p/alex-p_dying.webp",
 "data/p/alex-p_epic.webp",
 "data/p/alex-p_normal.webp",
 "data/p/alex.webp",
 "data/p/alex_dying.webp",
 "data/p/alex_epic.webp",
 "data/p/alex_normal.webp",
 "data/p/anthony.webp",
 "data/p/anthony_dying.webp",
 "data/p/anthony_epic.webp",
 "data/p/anthony_normal.webp",
 "data/p/ian.webp",
 "data/p/ian_dying.webp",
 "data/p/ian_epic.webp",
 "data/p/ian_normal.webp",
 "data/p/jordan.webp",
 "data/p/jordan_dying.webp",
 "data/p/jordan_epic.webp",
 "data/p/jordan_normal.webp",
 "data/p/josh.webp",
 "data/p/josh_dying.webp",
 "data/p/josh_epic.webp",
 "data/p/josh_normal.webp",
 "data/p/melinda.webp",
 "data/p/melinda_dying.webp",
 "data/p/melinda_epic.webp",
 "data/p/melinda_normal.webp",
 "data/p/roman.webp",
 "data/p/roman_dying.webp",
 "data/p/roman_epic.webp",
 "data/p/roman_normal.webp",
 "data/p/strom.webp",
 "data/p/strom_dying.webp",
 "data/p/strom_epic.webp",
 "data/p/strom_normal.webp"
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(PRECACHE)));
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('stromo-table-') && k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('message', e => { if (e.data === 'skipWaiting') self.skipWaiting(); });

self.addEventListener('fetch', e => {
  const req = e.request; if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // Fresh data when online, cached copy when not: the bundled library and the rankings site's deck list.
  if (url.pathname.endsWith('/data/library.json') || url.pathname === '/forge/rankings/decks.json') {
    e.respondWith(fetch(req).then(r => { if (r.ok) { const c = r.clone(); caches.open(CACHE).then(x => x.put(req, c)); } return r; })
      .catch(() => caches.match(req, { ignoreSearch: true }).then(r => r || Response.error())));
    return;
  }
  // Fonts: cache on first use.
  if (url.host === 'fonts.googleapis.com' || url.host === 'fonts.gstatic.com') {
    e.respondWith(caches.match(req).then(hit => hit || fetch(req).then(r => { const c = r.clone(); caches.open(CACHE).then(x => x.put(req, c)); return r; })));
    return;
  }
  if (url.origin !== location.origin) return;
  // The app itself: cache first (offline), falling back to the network. Page navigations get the app shell.
  e.respondWith(caches.match(req, { ignoreSearch: true }).then(hit => hit || fetch(req).then(r => {
    if (r.ok && url.pathname.includes('/magic/table/app/')) { const c = r.clone(); caches.open(CACHE).then(x => x.put(req, c)); }
    return r;
  }).catch(() => req.mode === 'navigate' ? caches.match('./') : Response.error())));
});
