// Offline support. The app's own files are fetched fresh when there's a connection and served from the
// cache when there isn't. The big files (the text reader, help videos, the sample store) live in a cache of
// their own that survives app updates; the app downloads them right after install (warmOffline in app.js),
// so maps can be built and orders read with no signal at all.
const VERSION = '2.1.12';
const SHELL_CACHE = 'sfs-shell-' + VERSION, FILES_CACHE = 'sfs-files-6';   // rename FILES_CACHE whenever a file under help/ or sample/ changes
const CARRY = /\/vendor\//;                  // the reader's files never change, so they carry over to a new files cache
const SHELL = ['./', 'index.html', 'app.css', 'app.js', 'manifest.webmanifest', 'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/maskable-512.png'];
const BIG = /\/(vendor|help|sample)\//;

self.addEventListener('install', e => {
  e.waitUntil(caches.open(SHELL_CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    const keep = [SHELL_CACHE, FILES_CACHE], files = await caches.open(FILES_CACHE);
    for (const k of await caches.keys()) {
      if (!k.startsWith('sfs-') || keep.includes(k)) continue;
      const old = await caches.open(k);              // carry the reader's files over instead of downloading 11 MB again
      for (const req of await old.keys()) {
        if (!CARRY.test(new URL(req.url).pathname) || await files.match(req.url)) continue;
        const r = await old.match(req); if (r && r.status === 200) await files.put(req.url, r);
      }
      await caches.delete(k);
    }
    await self.clients.claim();
  })());
});

// a piece of a cached file, for browsers that ask for videos in ranges
async function piece(res, range) {
  const buf = await res.arrayBuffer(), n = buf.byteLength, m = /bytes=(\d*)-(\d*)/.exec(range);
  if (!m || (m[1] === '' && m[2] === '')) return new Response(buf, { status: 200, headers: res.headers });
  let a = m[1] === '' ? n - Number(m[2]) : Number(m[1]);
  const b = m[1] === '' || m[2] === '' ? n - 1 : Math.min(Number(m[2]), n - 1);
  if (a < 0) a = 0;
  if (a >= n || a > b) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${n}` } });
  return new Response(buf.slice(a, b + 1), { status: 206, headers: {
    'Content-Type': res.headers.get('Content-Type') || 'application/octet-stream', 'Content-Range': `bytes ${a}-${b}/${n}`,
    'Content-Length': String(b - a + 1), 'Accept-Ranges': 'bytes' } });
}

self.addEventListener('fetch', e => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  if (BIG.test(url.pathname)) {                    // cache first: these only change when FILES_CACHE is renamed
    e.respondWith((async () => {
      const c = await caches.open(FILES_CACHE), key = url.origin + url.pathname;
      let res = await c.match(key);
      if (!res) {
        res = await fetch(key);                      // always the whole file, even when the browser asked for a piece
        if (!res.ok) return res;
        await c.put(key, res.clone());               // stored before the page hears it's done
      }
      const range = req.headers.get('range');
      return range ? piece(res, range) : res;
    })());
    return;
  }
  // network first for the app itself, so updates arrive; no-cache makes the browser check with the server instead of
  // reusing a copy GitHub Pages said was good for 10 minutes
  e.respondWith(fetch(req, { cache: 'no-cache' }).then(res => {
    if (res.ok) { const copy = res.clone(); caches.open(SHELL_CACHE).then(c => c.put(req, copy)); }
    return res;
  }).catch(async () => (await caches.match(req, { ignoreSearch: true })) || (await caches.match('index.html')) || Response.error()));
});
