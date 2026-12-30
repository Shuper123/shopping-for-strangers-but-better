
{
// ---------- constants and state ----------
const CODE_RE = /^(?:[A-Z]{1,2}\d{1,2}|RX\d)$/;
const SAMS_RE = /^[A-Z]{1,4}\d{1,2}-\d{1,3}$/;   // Sam's Club labels every section: aisle F8, section 3 is "F8-3"
const I_MISREAD = /^1(\d{1,2})$/;           // capital I read as 1, e.g. I31 -> "131"
const WHITELIST = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const ZONES = [['GR', 'Grocery', '#1f6feb'], ['MD', 'Middle', '#d29922'], ['GM', 'General merch', '#8957e5'], ['BK', 'Back', '#1a7f64'], ['FT', 'Front', '#e8251a']];
const EXTRA_COLORS = ['#bf3989', '#0a7ea4', '#6e7781', '#9a6700'];
const BLOCKS_V = 4;   // shelf grouping version; 3: end caps find their shelf across the whole cap, a shelf two labels reach for goes to the nearer one
const STATUS = { r: 'read', i: 'read, I fixed', s: 'found on a second look', p: 'partly read', u: 'placed by you' };

const blankOrder = () => ({ items: [], result: null, start: 'auto', end: settings.anyExit ? 'any' : 'auto', cold: settings.coldLast, pins: {}, done: {}, picked: {}, flags: {}, reviewed: false, open: null, note: '', busy: '', reading: null, loaded: false });
const state = {
  tab: 'shop',                   // shop, maps or help
  editing: false,                // a map is open in the Maps setup steps
  step: 'map',
  shots: [],
  crop: { auto: true, top: 0.2048, bottom: 0.8095, mask: [0.875, 0.2143, 0.974, 0.2929], maskOn: true },   // top..mask: the by-hand fallback
  map: null,                     // {src: canvas|img, w, h, asset}
  marks: blankMarks(),
  build: null,                   // last build report
  store: { id: null, name: '', thumb: '' },
  undo: [],
  view: { s: 1, tx: 0, ty: 0, auto: true },
  mode: 'pan',
  sel: { code: null, place: null, zone: 'GR1', block: null },
  showDots: true,
  saving: { busy: false, again: false, last: 0, err: '' },
  staleAssets: [],               // map pictures a rebuild replaced, deleted after the next save
  order: null,
};
function blankMarks() {
  return { kind: '', codes: [], review: [], doors: [], checkouts: [], checkHours: [], pickup: null, fixes: {}, blocks: [], blocksV: BLOCKS_V, blocksSig: '', turn: {}, shelfFix: {}, zones: { cell: 36, cells: {} }, lines: {}, zoneStart: {}, notAisles: [], secCount: {}, secSeen: {}, secPending: {}, backs: {}, tables: {}, scales: [], fill: blankFill() };
}

// ---------- small helpers ----------
const $ = (s, r = document) => r.querySelector(s);
const el = (tag, props = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'text') e.textContent = v;
    else if (k === 'on') for (const [ev, fn] of Object.entries(v)) e.addEventListener(ev, fn);
    else if (k === 'cls') e.className = v;
    else if (v !== undefined && v !== null && v !== false) e.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids) if (k !== null && k !== undefined) e.append(k);
  return e;
};
const pre = c => (c.match(/^[A-Z]+/) || [''])[0];
const num = c => parseInt(c.slice(pre(c).length), 10);
const isSams = () => state.marks.kind === 'sams';
const aisleOf = c => String(c).split('-')[0];
const secOf = c => parseInt(String(c).split('-')[1], 10);
const median = a => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const mean = a => a.reduce((x, y) => x + y, 0) / a.length;
const sleep = ms => new Promise(r => setTimeout(r, ms));
// A kind's color (GR blue); a numbered display gets a shade of it, so GR1 and GR2 are told apart but still read as GR
const shade = (hex, f) => { const v = parseInt(hex.slice(1), 16); return '#' + [v >> 16, (v >> 8) & 255, v & 255].map(c => Math.round(f < 0 ? c * (1 + f) : c + (255 - c) * f)).map(c => c.toString(16).padStart(2, '0')).join(''); };
const kindColor = k => { const f = ZONES.find(x => x[0] === k); if (f) return f[2]; let h = 0; for (const ch of k) h = (h * 31 + ch.charCodeAt(0)) >>> 0; return EXTRA_COLORS[h % EXTRA_COLORS.length]; };
const zoneColor = z => { const n = num(z); return isNaN(n) ? kindColor(z) : shade(kindColor(pre(z)), [0, -0.42, 0.38, -0.62, 0.58][(Math.max(1, n) - 1) % 5]); };
const slug = s => (s || 'store').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'store';
function loadScript(src) {
  return new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => rej(new Error('Could not load ' + src)); document.head.append(s); });
}
function canvasOf(w, h) { const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h)); return c; }
function toBlob(c, type = 'image/png', q) { return new Promise((res, rej) => c.toBlob(b => b ? res(b) : rej(new Error('Could not encode the map')), type, q)); }

// ---------- storage on this phone (IndexedDB) ----------
// stores: one document per store map; blobs: map pictures; kv: small things. Nothing leaves the phone.
const DB = (() => {
  let dbp = null;
  const open = () => dbp || (dbp = new Promise((res, rej) => {
    const r = indexedDB.open('shopping-for-strangers', 1);
    r.onupgradeneeded = () => { const d = r.result; for (const n of ['stores', 'blobs', 'kv']) if (!d.objectStoreNames.contains(n)) d.createObjectStore(n); };
    r.onsuccess = () => res(r.result);
    r.onerror = () => { dbp = null; rej(r.error || new Error('Storage is not available')); };
  }));
  const run = async (name, mode, fn) => {
    const d = await open();
    return new Promise((res, rej) => {
      const t = d.transaction(name, mode), rq = fn(t.objectStore(name));
      let out;
      if (rq) rq.onsuccess = () => { out = rq.result; };
      t.oncomplete = () => res(out);
      t.onerror = () => rej(t.error || new Error('Storage error'));
      t.onabort = () => rej(t.error || new Error('Storage error'));
    });
  };
  return {
    get: (n, k) => run(n, 'readonly', st => st.get(k)),
    put: (n, k, v) => run(n, 'readwrite', st => st.put(v, k)),
    del: (n, k) => run(n, 'readwrite', st => st.delete(k)),
    all: async n => {
      const d = await open();
      return new Promise((res, rej) => {
        const t = d.transaction(n, 'readonly'), out = [], c = t.objectStore(n).openCursor();
        c.onsuccess = () => { const cur = c.result; if (cur) { out.push([cur.key, cur.value]); cur.continue(); } };
        t.oncomplete = () => res(out); t.onerror = () => rej(t.error);
      });
    },
  };
})();
const newId = () => (self.crypto && crypto.randomUUID ? crypto.randomUUID().replace(/-/g, '') : Date.now().toString(36) + Math.random().toString(36).slice(2)).slice(0, 20);
let persistAsked = false;
function askPersist() { if (persistAsked) return; persistAsked = true; try { navigator.storage && navigator.storage.persist && navigator.storage.persist(); } catch (e) { /* the browser decides */ } }
const settings = { coldLast: true, anyExit: false, learnSections: true, awake: true, buzz: true, theme: 'auto', glimpse: false, weighTogether: true, weighNames: {}, produceLoop: true, cartPlan: true, underNames: {} };
const buzz = p => { try { if (settings.buzz && navigator.vibrate) navigator.vibrate(p); } catch (e) { /* no vibration here */ } };
function loadSettings() { try { Object.assign(settings, JSON.parse(localStorage.getItem('sfs-settings') || '{}')); } catch (e) { /* defaults */ } applyTheme(); }
function saveSettings() { try { localStorage.setItem('sfs-settings', JSON.stringify(settings)); } catch (e) { /* this browser keeps no notes */ } }
function applyTheme() { if (settings.theme === 'light' || settings.theme === 'dark') document.documentElement.dataset.theme = settings.theme; else document.documentElement.removeAttribute('data-theme'); }
function recentIds() { try { return JSON.parse(localStorage.getItem('sfs-recent') || '[]'); } catch (e) { return []; } }
function touchRecent(id) { try { localStorage.setItem('sfs-recent', JSON.stringify([id, ...recentIds().filter(x => x !== id)].slice(0, 30))); } catch (e) { /* no matter */ } }

// ---------- working with no signal ----------
// The service worker keeps the app's own files as they load. The big ones (the text reader, help videos, the
// sample store) are downloaded right after install, so a phone that has no signal in the store can still build
// maps and read orders.
const offline = { state: 'checking', done: 0, total: 0 };   // checking, downloading, ready, partial, none
const swOn = 'serviceWorker' in navigator && (location.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(location.hostname));
function offlineFiles() {
  let simd = true;                                  // the reader uses the faster engine file where the phone supports it
  try { simd = WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11])); } catch (e) { simd = false; }
  return ['vendor/tesseract.min.js', 'vendor/worker.min.js', `vendor/tesseract-core-${simd ? 'simd-' : ''}lstm.wasm.js`, 'vendor/eng-best-int.js', 'vendor/eng-fast.js',
    'help/map-shots.svg', 'help/order-shots.svg', ...['codes', 'unlabeled', 'backs', 'doors', 'sections', 'displays', 'shop', 'nothere'].map(c => `help/clip-${c}.mp4`),
    'sample/sample-store.json', 'sample/sample-order.png'];
}
function offlineText() {
  const o = offline;
  return o.state === 'ready' ? 'Ready. Maps, orders and routes all work with no signal.'
    : o.state === 'downloading' ? `Downloading what it needs to work with no signal: ${o.done} of ${o.total} files (about 11 MB in all, once). Keep the app open on Wi-Fi or data until this says Ready.`
    : o.state === 'partial' ? `${o.total - o.done} of ${o.total} files still need to download before it works with no signal. It tries again whenever the app opens with a connection.`
    : o.state === 'none' ? "This browser can't keep the app for use with no signal. Open it in Chrome or Safari and add it to your home screen."
    : 'Checking whether everything is on this phone.';
}
function offlineChanged() {
  for (const n of document.querySelectorAll('[data-offline]')) {
    if (n.dataset.offline === 'note') n.hidden = !['downloading', 'partial'].includes(offline.state);
    else if (n.dataset.offline === 'retry') n.hidden = offline.state !== 'partial';
    else n.textContent = offlineText();
  }
}
let warming = null;
function warmOffline() {
  if (warming) return warming;
  return warming = (async () => {
    if (!swOn || !window.caches) { offline.state = 'none'; return offlineChanged(); }
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) await new Promise(r => { navigator.serviceWorker.addEventListener('controllerchange', r, { once: true }); setTimeout(r, 8000); });
    if (!navigator.serviceWorker.controller) { offline.state = 'partial'; return offlineChanged(); }
    const files = offlineFiles(), have = async f => !!(await caches.match(new URL(f, location.href).href));
    const missing = [];
    for (const f of files) if (!(await have(f))) missing.push(f);
    offline.total = files.length; offline.done = files.length - missing.length;
    offline.state = missing.length ? 'downloading' : 'ready'; offlineChanged();
    for (const f of missing) {
      try { const r = await fetch(f); if (r.ok) { await r.arrayBuffer(); if (await have(f)) offline.done++; } } catch (e) { /* no signal: tried again next time */ }
      offlineChanged();
    }
    offline.state = offline.done === offline.total ? 'ready' : 'partial';
    if (offline.state === 'ready') askPersist();
    offlineChanged();
  })().catch(() => { offline.state = 'partial'; offlineChanged(); }).finally(() => { warming = null; });
}
const offlineNote = () => el('div', { cls: 'card note-card', 'data-offline': 'note', hidden: ['downloading', 'partial'].includes(offline.state) ? undefined : true },
  el('p', { 'data-offline': 'text', text: offlineText() }));

// ---------- text reader (Tesseract.js, served from this tool's own files) ----------
// Two English models read differently: the best model misses some narrow 1s that the fast model gets, and the
// other way round, so every screenshot is read by both.
let ocrB = null, ocrF = null, ocrProgress = null, ocrReady = null, ocrPairs = null;
function ocrMake(kind) {
  const bin = atob(kind === 'best' ? self.AISLE_ENG_GZ_B64 : self.AISLE_ENG_FAST_GZ_B64), data = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) data[i] = bin.charCodeAt(i);
  const abs = p => new URL(p, location.href).href;
  return Tesseract.createWorker([{ code: 'eng', data }], 1, {
    workerPath: abs('vendor/worker.min.js'), corePath: abs('vendor/'), cacheMethod: 'none',
    logger: m => { if (ocrProgress && m.status === 'recognizing text') ocrProgress(m.progress); },
  });
}
function getOcr(note) {
  if (ocrB && ocrF) return Promise.resolve();
  if (note) note('Loading the text reader (about 11 MB, once)');
  return ocrReady || (ocrReady = (async () => {
    if (!window.Tesseract) await loadScript('vendor/tesseract.min.js');
    if (!self.AISLE_ENG_GZ_B64) await loadScript('vendor/eng-best-int.js');
    if (!self.AISLE_ENG_FAST_GZ_B64) await loadScript('vendor/eng-fast.js');
    const [b, f] = await Promise.all([ocrMake('best'), ocrMake('fast')]);
    await Promise.all([b.setParameters({ tessedit_pageseg_mode: '11' }), f.setParameters({ tessedit_pageseg_mode: '11' })]);
    ocrB = b; ocrF = f;
  })().catch(e => {
    ocrReady = null;
    if (offline.state !== 'ready' && (!navigator.onLine || /Could not load|Failed to fetch|NetworkError|importScripts/i.test(String(e && e.message))))
      throw new Error("The text reader isn't on this phone yet. Connect to the internet and keep the app open until Settings says it's ready to work with no signal (about 11 MB, once).");
    throw e;
  }));
}
// Orders are read by as many best/fast pairs as the phone has cores for: one pair on a small phone, up to three on a big one.
function getPairs(note) {
  const want = (window.__readCfg && window.__readCfg.pairs) || Math.max(1, Math.min(3, Math.floor((navigator.hardwareConcurrency || 2) / 3)));
  return ocrPairs || (ocrPairs = (async () => {
    await getOcr(note);
    let extra = [];
    try { extra = await Promise.all(Array.from({ length: want - 1 }, () => Promise.all([ocrMake('best'), ocrMake('fast')]))); } catch (e) { /* not enough memory: one pair will do */ }
    return [[ocrB, ocrF], ...extra];
  })().catch(e => { ocrPairs = null; throw e; }));
}
async function readWords(canvas, worker = ocrB) {
  const { data } = await worker.recognize(canvas, {}, { blocks: true });
  const out = [];
  for (const b of data.blocks || []) for (const p of b.paragraphs || []) for (const l of p.lines || []) for (const w of l.words || []) {
    out.push({ t: (w.text || '').trim(), c: w.confidence, x: (w.bbox.x0 + w.bbox.x1) / 2, y: (w.bbox.y0 + w.bbox.y1) / 2 });
  }
  return out;
}
// Floor, shelves and the white outside the store all turn white, so only the dark labels are left to read.
// Without this, a shot that is mostly white space gets its floor read as ink and no labels come out.
function flatten(src) {
  const c = canvasOf(src.width, src.height), g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(src, 0, 0);
  const img = g.getImageData(0, 0, c.width, c.height), a = img.data;
  for (let i = 0; i < a.length; i += 4) if (a[i] * 0.299 + a[i + 1] * 0.587 + a[i + 2] * 0.114 >= 215) a[i] = a[i + 1] = a[i + 2] = 255;
  g.putImageData(img, 0, 0);
  return c;
}
function scaled(src, k, thr) {
  const c = canvasOf(src.width * k, src.height * k), g = c.getContext('2d');
  g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high';
  g.drawImage(src, 0, 0, c.width, c.height);
  if (thr) {
    const d = g.getImageData(0, 0, c.width, c.height), a = d.data;
    for (let i = 0; i < a.length; i += 4) { const v = (a[i] * 0.299 + a[i + 1] * 0.587 + a[i + 2] * 0.114) < thr ? 0 : 255; a[i] = a[i + 1] = a[i + 2] = v; }
    g.putImageData(d, 0, 0);
  }
  return c;
}

// ---------- screenshots ----------
async function decodeFile(file) {
  if ('createImageBitmap' in window) { try { return await createImageBitmap(file); } catch (e) { /* fall back */ } }
  const url = URL.createObjectURL(file), img = new Image();
  img.src = url; await img.decode(); URL.revokeObjectURL(url);
  return img;
}
async function addShots(files) {
  for (const f of files) {
    if (!/^image\//.test(f.type) && !/\.(png|jpe?g|webp)$/i.test(f.name)) continue;
    try {
      const img = await decodeFile(f);
      state.shots.push({ name: f.name, img, w: img.width || img.naturalWidth, h: img.height || img.naturalHeight, thumb: URL.createObjectURL(f), bad: false, auto: null });
    } catch (e) { flash('Could not open ' + f.name); }
  }
  findLayouts();
  renderPanel();
}

// ---------- finding the map in each screenshot ----------
// The title bar, the zoom buttons and the item card stay put from shot to shot while the map slides under them,
// so whatever changes between screenshots of the same size is map. Works for any phone and any sheet height.
function findLayouts() {
  const groups = new Map();
  for (const s of state.shots) { const k = s.w + 'x' + s.h; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(s); }
  for (const list of groups.values()) {
    let lay = null;
    if (list.length >= 2) { try { lay = detectLayout(list); } catch (e) { lay = null; } }
    for (const s of list) s.auto = lay;
  }
}
function bestRun(prof, thr, gap) {               // the stretch with the most change, allowing short quiet gaps
  let best = null, cur = null, last = -1e9;
  for (let i = 0; i < prof.length; i++) {
    if (prof[i] <= thr) continue;
    if (cur && i - last - 1 <= gap) { cur.b = i; cur.m += prof[i]; }
    else { if (cur && (!best || cur.m > best.m)) best = cur; cur = { a: i, b: i, m: prof[i] }; }
    last = i;
  }
  if (cur && (!best || cur.m > best.m)) best = cur;
  return best;
}
function detectLayout(list) {
  const W = list[0].w, H = list[0].h, q = 4, w = Math.round(W / q), h = Math.round(H / q), n = list.length, N = w * h;
  const lo = new Uint8Array(N).fill(255), hi = new Uint8Array(N), sum = new Float32Array(N);
  const c = canvasOf(w, h), g = c.getContext('2d', { willReadFrequently: true });
  g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high';
  for (const s of list) {
    g.fillStyle = '#fff'; g.fillRect(0, 0, w, h); g.drawImage(s.img, 0, 0, w, h);
    const d = g.getImageData(0, 0, w, h).data;
    for (let i = 0, p = 0; i < N; i++, p += 4) {
      const v = (d[p] * 77 + d[p + 1] * 150 + d[p + 2] * 29) >> 8;
      if (v < lo[i]) lo[i] = v;
      if (v > hi[i]) hi[i] = v;
      sum[i] += v;
    }
  }
  // rows: judged across the middle of the screen, away from the zoom buttons and the card's edges
  const cx0 = Math.round(w * 0.12), cx1 = Math.round(w * 0.88), rowF = new Float32Array(h);
  for (let y = 0; y < h; y++) { let k = 0; for (let x = cx0; x < cx1; x++) if (hi[y * w + x] - lo[y * w + x] > 12) k++; rowF[y] = k / (cx1 - cx0); }
  const rr = bestRun(rowF, 0.02, Math.round(h * 0.03));
  if (!rr) return null;
  const colF = new Float32Array(w);
  for (let x = 0; x < w; x++) { let k = 0; for (let y = rr.a; y <= rr.b; y++) if (hi[y * w + x] - lo[y * w + x] > 12) k++; colF[x] = k / (rr.b - rr.a + 1); }
  const cr = bestRun(colF, 0.02, Math.round(w * 0.03));
  if (!cr) return null;
  const x0 = cr.a * q, x1 = Math.min(W, (cr.b + 1) * q), y0 = rr.a * q, y1 = Math.min(H, (rr.b + 1) * q) - Math.round(H * 0.006);   // the card's shadow
  if (y1 - y0 < H * 0.25 || x1 - x0 < W * 0.35) return null;
  // anything that stays put inside the map area (the zoom buttons) gets covered
  const still = i => hi[i] - lo[i] <= 4, inked = i => still(i) && sum[i] / n < 238;
  const seen = new Uint8Array(N), vw = cr.b - cr.a + 1, vh = rr.b - rr.a + 1, rects = [];
  for (let y = rr.a; y <= rr.b; y++) for (let x = cr.a; x <= cr.b; x++) {
    const i0 = y * w + x;
    if (seen[i0] || !inked(i0)) continue;
    const comp = [i0]; seen[i0] = 1;
    let bx0 = x, bx1 = x, by0 = y, by1 = y;
    for (let t = 0; t < comp.length; t++) {
      const k = comp[t], kx = k % w, ky = (k - kx) / w;
      if (kx < bx0) bx0 = kx; if (kx > bx1) bx1 = kx; if (ky < by0) by0 = ky; if (ky > by1) by1 = ky;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        const nx = kx + dx, ny = ky + dy;
        if (nx < cr.a || nx > cr.b || ny < rr.a || ny > rr.b) continue;
        const j = ny * w + nx;
        if (!seen[j] && inked(j)) { seen[j] = 1; comp.push(j); }
      }
    }
    const bw = bx1 - bx0 + 1, bh = by1 - by0 + 1, big = Math.max(bw, bh);
    const nearEdge = bx0 - cr.a < vw * 0.25 || cr.b - bx1 < vw * 0.25 || by0 - rr.a < vh * 0.2 || rr.b - by1 < vh * 0.2;
    if (comp.length < 3 || big > vw * 0.35 || (big / Math.min(bw, bh) > 6 && big > vw * 0.12) || !nearEdge) continue;   // a thin bar is fine if short: the zoom-out '-'
    // grow over the button's still white face, but not far
    const pad = Math.ceil(big * 0.6) + 2, wx0 = Math.max(cr.a, bx0 - pad), wx1 = Math.min(cr.b, bx1 + pad), wy0 = Math.max(rr.a, by0 - pad), wy1 = Math.min(rr.b, by1 + pad);
    const grown = [...comp], mark = new Set(comp);
    let gx0 = bx0, gx1 = bx1, gy0 = by0, gy1 = by1;
    for (let t = 0; t < grown.length; t++) {
      const k = grown[t], kx = k % w, ky = (k - kx) / w;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = kx + dx, ny = ky + dy, j = ny * w + nx;
        if (nx < wx0 || nx > wx1 || ny < wy0 || ny > wy1 || mark.has(j) || !still(j)) continue;
        mark.add(j); grown.push(j);
        if (nx < gx0) gx0 = nx; if (nx > gx1) gx1 = nx; if (ny < gy0) gy0 = ny; if (ny > gy1) gy1 = ny;
      }
    }
    rects.push([(gx0 - 7) * q - x0, (gy0 - 7) * q - y0, (gx1 + 8) * q - x0, (gy1 + 8) * q - y0]);   // the button and its soft shadow
  }
  // join overlapping boxes, keep them inside the band
  for (let changed = true; changed;) {
    changed = false;
    for (let i = 0; i < rects.length && !changed; i++) for (let j = i + 1; j < rects.length && !changed; j++) {
      const a = rects[i], b = rects[j];
      if (a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3]) { rects[i] = [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])]; rects.splice(j, 1); changed = true; }
    }
  }
  const masks = rects.map(([a, b, cc, d]) => ({ x0: Math.max(0, a), y0: Math.max(0, b), x1: Math.min(x1 - x0, cc), y1: Math.min(y1 - y0, d) }))
    .filter(m => m.x1 - m.x0 >= 8 && m.y1 - m.y0 >= 8);          // slivers of the card's edge
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0, masks, n };
}
function bandRect(shot) {
  if (state.crop.auto && shot.auto) return { x: shot.auto.x, y: shot.auto.y, w: shot.auto.w, h: shot.auto.h };
  const top = Math.round(shot.h * state.crop.top), bottom = Math.round(shot.h * state.crop.bottom);
  return { x: 0, y: top, w: shot.w, h: Math.max(10, bottom - top) };
}
function maskRects(shot) {
  if (state.crop.auto && shot.auto) return shot.auto.masks.map(m => ({ ...m }));
  if (!state.crop.maskOn) return [];
  const [x0, y0, x1, y1] = state.crop.mask, b = bandRect(shot);
  return [{ x0: x0 * shot.w - b.x, y0: y0 * shot.h - b.y, x1: x1 * shot.w - b.x, y1: y1 * shot.h - b.y }];
}
function bandCanvas(shot) {
  const b = bandRect(shot), c = canvasOf(b.w, b.h);
  c.getContext('2d').drawImage(shot.img, b.x, b.y, b.w, b.h, 0, 0, b.w, b.h);
  return c;
}

// The blue pin for the item you looked up sits on every screenshot. Paint it out with the floor and shelves around it.
function removePins(c) {
  const W = c.width, H = c.height, g = c.getContext('2d', { willReadFrequently: true });
  const img = g.getImageData(0, 0, W, H), d = img.data;
  const blue = k => { const p = k * 4, r = d[p], gg = d[p + 1], b = d[p + 2]; return b > 150 && b - r > 90 && b - gg > 50 && r < 90; };
  const seen = new Uint8Array(W * H), pins = [];
  for (let y = 0; y < H; y += 3) for (let x = 0; x < W; x += 3) {
    const s0 = y * W + x;
    if (seen[s0] || !blue(s0)) continue;
    let n = 0, x0 = x, x1 = x, y0 = y, y1 = y;
    const stack = [s0]; seen[s0] = 1;
    while (stack.length) {
      const k = stack.pop(), kx = k % W, ky = (k - kx) / W; n++;
      if (kx < x0) x0 = kx; if (kx > x1) x1 = kx; if (ky < y0) y0 = ky; if (ky > y1) y1 = ky;
      if (kx > 0 && !seen[k - 1] && blue(k - 1)) { seen[k - 1] = 1; stack.push(k - 1); }
      if (kx < W - 1 && !seen[k + 1] && blue(k + 1)) { seen[k + 1] = 1; stack.push(k + 1); }
      if (ky > 0 && !seen[k - W] && blue(k - W)) { seen[k - W] = 1; stack.push(k - W); }
      if (ky < H - 1 && !seen[k + W] && blue(k + W)) { seen[k + W] = 1; stack.push(k + W); }
    }
    const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
    const cutX = x0 === 0 || x1 === W - 1, cutY = y0 === 0 || y1 === H - 1;        // a pin cut off by the edge
    const dia = cutX && !cutY ? bh : cutY && !cutX ? bw : Math.max(bw, bh);
    if (dia < 24 || dia > W * 0.3 || n / (bw * bh) < 0.5) continue;
    if (!cutX && !cutY && Math.min(bw, bh) / dia < 0.8) continue;
    const r = dia / 2;
    const cx = !cutX ? (x0 + x1) / 2 : x0 === 0 ? x1 - r : x0 + r;
    const cy = !cutY ? (y0 + y1) / 2 : y0 === 0 ? y1 - r : y0 + r;
    let ring = 0, looked = 0;                                // a pin has a white ring round its blue disc; icons and buttons don't
    for (let a = 0; a < 36; a++) {
      const px = Math.round(cx + Math.cos(a * Math.PI / 18) * r * 1.06), py = Math.round(cy + Math.sin(a * Math.PI / 18) * r * 1.06);
      if (px < 0 || py < 0 || px >= W || py >= H) continue;
      const p = (py * W + px) * 4; looked++;
      if (d[p] > 215 && d[p + 1] > 215 && d[p + 2] > 215) ring++;
    }
    if (looked < 8 || ring / looked < 0.6) continue;
    pins.push({ cx, cy, r });
  }
  for (const p of pins) paintOut(d, W, H, p);
  if (pins.length) g.putImageData(img, 0, 0);
  return pins.length;
}
function paintOut(d, W, H, { cx, cy, r }) {
  const R = r * 1.3;
  const inPin = (x, y) => {
    const dx = x - cx, dy = y - cy;
    if (dx * dx + dy * dy <= R * R) return true;
    const t = dy / r;                                       // the pointer and its soft shadow under the disc
    return t >= 0.8 && t <= 1.72 && Math.abs(dx) <= r * (0.5 - 0.6 * Math.max(0, t - 1.3)) + 4;
  };
  paintRegion(d, W, H, inPin, Math.max(0, Math.floor(cx - R - 1)), Math.min(W - 1, Math.ceil(cx + R + 1)), Math.max(0, Math.floor(cy - R - 1)), Math.min(H - 1, Math.ceil(cy + 1.75 * r + 4)));
}
// Fill the pixels inside a region from what is just outside it, along rows or columns, whichever way the shelves run.
function paintRegion(d, W, H, inPin, xa, xb, ya, yb) {
  const lum = p => (d[p] + d[p + 1] + d[p + 2]) / 3;
  // a few light pixels just past the edge of the pin (skipping label text), as one colour
  const sample = (x, y, dx, dy) => {
    const light = [], white = [];             // floor or shelf; white only counts where nothing else is near (outside the store)
    for (let k = 2; k <= 30 && light.length < 5; k++) {
      const sx = x + dx * k, sy = y + dy * k;
      if (sx < 0 || sy < 0 || sx >= W || sy >= H) break;
      const p = (sy * W + sx) * 4, v = lum(p);
      if (v >= 252) white.push(p); else if (v >= 195) light.push(p);
    }
    const got = light.length >= 2 ? light : white.length ? white : light;
    if (!got.length) return null;
    const med = ch => { const v = got.map(p => d[p + ch]).sort((a, b) => a - b); return v[v.length >> 1]; };
    return [med(0), med(1), med(2)];
  };
  const lines = horiz => {
    const out = [];
    const [a0, a1, b0, b1] = horiz ? [ya, yb, xa, xb] : [xa, xb, ya, yb];
    for (let u = a0; u <= a1; u++) {
      let first = -1, last = -1;
      for (let v = b0; v <= b1; v++) { const [x, y] = horiz ? [v, u] : [u, v]; if (inPin(x, y)) { if (first < 0) first = v; last = v; } }
      if (first < 0) continue;
      let A = horiz ? sample(first, u, -1, 0) : sample(u, first, 0, -1), B = horiz ? sample(last, u, 1, 0) : sample(u, last, 0, 1);
      const white = c => c && c[0] + c[1] + c[2] >= 3 * 252;          // a label's white outline gives way to the floor or shelf opposite
      if (white(A) && B && !white(B)) A = B; else if (white(B) && A && !white(A)) B = A;
      out.push({ u, first, last, A: A || B, B: B || A });
    }
    return out;
  };
  const same = l => l.A && l.B && Math.abs((l.A[0] + l.A[1] + l.A[2]) - (l.B[0] + l.B[1] + l.B[2])) < 30;
  const hz = lines(true), vt = lines(false);
  const score = ls => ls.length ? ls.filter(same).length / ls.length : 0;
  const horiz = score(hz) >= score(vt), use = horiz ? hz : vt;
  for (const l of use) {
    if (!l.A) continue;
    const mid = (l.first + l.last) / 2, avg = same(l) ? l.A.map((v, i) => (v + l.B[i]) >> 1) : null;
    for (let v = l.first; v <= l.last; v++) {
      const [x, y] = horiz ? [v, l.u] : [l.u, v];
      if (!inPin(x, y)) continue;
      const col = avg || (v < mid ? l.A : l.B), p = (y * W + x) * 4;
      d[p] = col[0]; d[p + 1] = col[1]; d[p + 2] = col[2]; d[p + 3] = 255;
    }
  }
}

// Zoom buttons that slipped into a stitched map: a short dark - or + on a white button face. Paints each one out.
function cleanButtons(c) {
  const W = c.width, H = c.height, g = c.getContext('2d', { willReadFrequently: true });
  const img = g.getImageData(0, 0, W, H), d = img.data;
  const lum = i => (d[i * 4] + d[i * 4 + 1] + d[i * 4 + 2]) / 3;
  const seen = new Uint8Array(W * H), found = [];
  for (let y = 0; y < H; y += 2) for (let x = 0; x < W; x++) {
    const i0 = y * W + x;
    if (seen[i0] || lum(i0) >= 110) continue;
    const comp = [i0]; seen[i0] = 1;
    let x0 = x, x1 = x, y0 = y, y1 = y, big = false;
    for (let t = 0; t < comp.length; t++) {
      const k = comp[t], kx = k % W, ky = (k - kx) / W;
      if (kx < x0) x0 = kx; if (kx > x1) x1 = kx; if (ky < y0) y0 = ky; if (ky > y1) y1 = ky;
      if (comp.length > 3000) { big = true; break; }
      for (const j of [k - 1, k + 1, k - W, k + W]) if (j >= 0 && j < W * H && !seen[j] && Math.abs((j % W) - kx) <= 1 && lum(j) < 110) { seen[j] = 1; comp.push(j); }
    }
    if (big) continue;
    const w = x1 - x0 + 1, h = y1 - y0 + 1, fill = comp.length / (w * h);
    let kind = null;
    if (w >= 18 && w <= 80 && h >= 2 && h <= 10 && fill > 0.7) kind = '-';
    else if (w >= 18 && w <= 80 && h >= 18 && h <= 80 && Math.abs(w - h) <= 0.2 * Math.max(w, h) && fill < 0.4) {
      const mx = (x0 + x1) >> 1, my = (y0 + y1) >> 1;
      let row = 0, col = 0;
      for (let k = x0; k <= x1; k++) if (lum(my * W + k) < 110) row++;
      for (let k = y0; k <= y1; k++) if (lum(k * W + mx) < 110) col++;
      if (row > 0.8 * w && col > 0.8 * h) kind = '+';
    }
    if (!kind) continue;
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    let white = 0, n = 0;                     // it sits on a white button face, unlike a dash in a label
    for (const r of [0.6 * w, 0.75 * w, 0.9 * w]) for (let k = 0; k < 48; k++) {
      const px = Math.round(cx + r * Math.cos(k * Math.PI / 24)), py = Math.round(cy + r * Math.sin(k * Math.PI / 24));
      if (px < 0 || py < 0 || px >= W || py >= H) continue;
      n++; if (lum(py * W + px) >= 250) white++;
    }
    if (n && white / n >= 0.9) found.push({ cx, cy, s: 1.6 * w });   // the button plus its soft shadow
  }
  for (const b of found) {
    const xa = Math.max(0, Math.floor(b.cx - b.s)), xb = Math.min(W - 1, Math.ceil(b.cx + b.s)), ya = Math.max(0, Math.floor(b.cy - b.s)), yb = Math.min(H - 1, Math.ceil(b.cy + b.s + 20));
    paintRegion(d, W, H, (x, y) => x >= xa && x <= xb && y >= ya && y <= yb, xa, xb, ya, yb);
  }
  if (found.length) g.putImageData(img, 0, 0);
  return found.length;
}

// ---------- building the map ----------
const inRects = (ms, x, y) => !!ms && ms.some(m => x > m.x0 && x < m.x1 && y > m.y0 && y < m.y1);
// at: maps a point of the read picture back to the screenshot (a turned picture); sams: Sam's Club labels only
function codesFromWords(words, k, masks, { at = null, sams = false } = {}) {
  const out = [];
  for (const w of words) {
    if (!w.t || w.c <= 50) continue;
    const p = at ? at(w.x / k, w.y / k) : { x: w.x / k, y: w.y / k }, x = p.x, y = p.y;
    if (inRects(masks, x, y)) continue;
    let code = w.t, fixed = false;
    if (SAMS_RE.test(code)) { out.push({ code, x, y, fixed, sams: true }); continue; }
    if (sams) continue;
    if (!CODE_RE.test(code)) { const m = I_MISREAD.exec(code); if (!m) continue; code = 'I' + m[1]; fixed = true; }
    out.push({ code, x, y, fixed });
  }
  return out;
}
// Sam's Club maps box every section, and the box lines break up the reading. Keep only the dark ink, without
// the long straight runs that make the boxes (letters are shorter than 24 screen pixels), scaled up by k.
function unboxed(src, k) {
  const c = scaled(src, k), g = c.getContext('2d', { willReadFrequently: true }), W = c.width, H = c.height;
  const im = g.getImageData(0, 0, W, H), a = im.data, ink = new Uint8Array(W * H), kill = new Uint8Array(W * H), L = 24 * k;
  for (let i = 0, p = 0; p < W * H; i += 4, p++) ink[p] = a[i] * 0.299 + a[i + 1] * 0.587 + a[i + 2] * 0.114 < 170 ? 1 : 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W;) {
    if (!ink[y * W + x]) { x++; continue; }
    let e = x; while (e < W && ink[y * W + e]) e++;
    if (e - x >= L) for (let t = x; t < e; t++) kill[y * W + t] = 1;
    x = e;
  }
  for (let x = 0; x < W; x++) for (let y = 0; y < H;) {
    if (!ink[y * W + x]) { y++; continue; }
    let e = y; while (e < H && ink[e * W + x]) e++;
    if (e - y >= L) for (let t = y; t < e; t++) kill[t * W + x] = 1;
    y = e;
  }
  for (let i = 0, p = 0; p < W * H; i += 4, p++) { const v = ink[p] && !kill[p] ? 0 : 255; a[i] = a[i + 1] = a[i + 2] = v; a[i + 3] = 255; }
  g.putImageData(im, 0, 0);
  return c;
}
// The same picture turned a quarter turn left, so labels printed down the end of an aisle read across
function turnedLeft(src) {
  const c = canvasOf(src.height, src.width), g = c.getContext('2d');
  g.translate(0, src.width); g.rotate(-Math.PI / 2); g.drawImage(src, 0, 0);
  return c;
}
async function readSams(s) {                 // every Sam's Club label in one screenshot
  const u2 = unboxed(s.band, 2), W = s.band.width;
  const [[a, c], [b, d]] = await Promise.all([      // the two readers work side by side, each on two pictures
    (async () => [await readWords(u2, ocrB), await readWords(unboxed(s.band, 3), ocrB)])(),
    (async () => [await readWords(u2, ocrF), await readWords(turnedLeft(u2), ocrF)])()]);
  const opt = { sams: true };
  return [...codesFromWords(a, 2, s.masks, opt), ...codesFromWords(b, 2, s.masks, opt), ...codesFromWords(c, 3, s.masks, opt),
    ...codesFromWords(d, 2, s.masks, { sams: true, at: (x, y) => ({ x: W - y, y: x }) })];
}
function uniqueClean(list) {             // codes read at one spot only (both models may read the same label)
  const by = {}, out = {};
  for (const r of list) if (!r.fixed) (by[r.code] = by[r.code] || []).push(r);
  for (const [c, rs] of Object.entries(by)) {
    if (rs.every(r => Math.abs(r.x - rs[0].x) <= 5 && Math.abs(r.y - rs[0].y) <= 5)) out[c] = { x: mean(rs.map(r => r.x)), y: mean(rs.map(r => r.y)) };
  }
  return out;
}
// Two shots that share a single label: line them up by it, try nudging b a few pixels each way, and keep the
// placement only if the shots' pixels match where they overlap. Pixels are compared only where a has something
// drawn (not bare floor), so an empty stretch of floor can't vouch for a match, and not under either shot's map
// buttons. Nearly all of them must match, which a wrong placement can't manage. Returns b's offset or null.
function pixelLink(a, b, dx, dy, ma = [], mb = []) {
  const pa = a.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, a.width, a.height).data;
  const pb = b.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, b.width, b.height).data;
  const N = 6, x0 = Math.max(0, Math.round(dx)) + N, y0 = Math.max(0, Math.round(dy)) + N;
  const x1 = Math.min(a.width, Math.round(dx) + b.width) - N, y1 = Math.min(a.height, Math.round(dy) + b.height) - N;
  if (x1 - x0 < 80 || y1 - y0 < 40) return null;
  const pts = [];
  for (let y = y0; y < y1; y += 2) for (let x = x0; x < x1; x += 2) {
    const p = (y * a.width + x) * 4, r = pa[p], g = pa[p + 1], bb = pa[p + 2];
    if (pa[p + 3] === 255 && !(bb - r >= 15 && r > 200) && !(r > 248 && g > 248 && bb > 248) && !inRects(ma, x, y)) pts.push(x, y);
  }
  if (pts.length < 2 * 400) return null;
  let best = null;
  for (let oy = -N; oy <= N; oy++) for (let ox = -N; ox <= N; ox++) {
    const bx = Math.round(dx) + ox, by = Math.round(dy) + oy;
    let good = 0, cnt = 0;
    for (let k = 0; k < pts.length; k += 2) {
      const bxp = pts[k] - bx, byp = pts[k + 1] - by;
      if (inRects(mb, bxp, byp)) continue;
      const p = (pts[k + 1] * a.width + pts[k]) * 4, q = (byp * b.width + bxp) * 4;
      if (pb[q + 3] !== 255) continue;
      cnt++;
      if (Math.abs(pa[p] - pb[q]) + Math.abs(pa[p + 1] - pb[q + 1]) + Math.abs(pa[p + 2] - pb[q + 2]) < 90) good++;
    }
    if (cnt < 400) continue;
    if (!best || good / cnt > best.share) best = { dx: bx, dy: by, share: good / cnt, n: cnt };
  }
  return best && best.share >= 0.85 ? best : null;
}
function stitch(shots, { pixels = false } = {}) {
  const n = shots.length, edges = [];
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
    const a = shots[i].clean, b = shots[j].clean, shared = Object.keys(a).filter(c => b[c]);
    if (shared.length < 2) continue;
    const dx = shared.map(c => a[c].x - b[c].x), dy = shared.map(c => a[c].y - b[c].y);
    const mx = median(dx), my = median(dy);
    const inl = shared.map((c, k) => [dx[k], dy[k]]).filter(([x, y]) => Math.abs(x - mx) <= 3 && Math.abs(y - my) <= 3);
    if (inl.length >= 2) edges.push({ i, j, dx: mean(inl.map(v => v[0])), dy: mean(inl.map(v => v[1])), n: inl.length, shared: shared.length });
  }
  const strong = edges.filter(e => e.n >= 3);
  const pos = Array(n).fill(null);
  const deg = Array(n).fill(0);
  for (const e of strong) { deg[e.i] += e.n; deg[e.j] += e.n; }
  const start = deg.indexOf(Math.max(...deg));
  pos[start] = { x: 0, y: 0 };
  const grow = list => {
    for (;;) {
      let best = null;
      for (const e of list) {
        const a = pos[e.i], b = pos[e.j];
        if ((a && !b) || (!a && b)) if (!best || e.n > best.n) best = e;
      }
      if (!best) return;
      if (pos[best.i]) pos[best.j] = { x: pos[best.i].x + best.dx, y: pos[best.i].y + best.dy };
      else pos[best.i] = { x: pos[best.j].x - best.dx, y: pos[best.j].y - best.dy };
    }
  };
  grow(strong);
  grow(edges);                              // weaker links (2 labels) only for shots still unplaced
  // Sam's Club: a shot of a stretch with few labels (the registers, produce) may share just one with the rest
  for (let changed = pixels; changed;) {
    changed = false;
    for (let j = 0; j < n; j++) {
      if (pos[j] || !shots[j].band) continue;
      for (let i = 0; i < n && !pos[j]; i++) {
        if (!pos[i] || !shots[i].band) continue;
        const a = shots[i].clean, b = shots[j].clean, shared = Object.keys(a).filter(c => b[c]);
        if (shared.length !== 1) continue;
        const c = shared[0], hit = pixelLink(shots[i].band, shots[j].band, a[c].x - b[c].x, a[c].y - b[c].y, shots[i].masks, shots[j].masks);
        if (hit) { pos[j] = { x: pos[i].x + hit.dx, y: pos[i].y + hit.dy }; edges.push({ i, j: j, dx: hit.dx, dy: hit.dy, n: 1, shared: 1 }); changed = true; }
      }
    }
  }
  let worst = 0;
  for (const e of edges) if (pos[e.i] && pos[e.j]) worst = Math.max(worst, Math.abs(pos[e.j].x - pos[e.i].x - e.dx), Math.abs(pos[e.j].y - pos[e.i].y - e.dy));
  return { pos, edges, worst };
}
function compose(shots, pos) {
  const placed = shots.map((s, k) => ({ s, p: pos[k] })).filter(o => o.p);
  const minx = Math.min(...placed.map(o => o.p.x)), miny = Math.min(...placed.map(o => o.p.y));
  const W = Math.ceil(Math.max(...placed.map(o => o.p.x + o.s.band.width)) - minx);
  const H = Math.ceil(Math.max(...placed.map(o => o.p.y + o.s.band.height)) - miny);
  const f = Math.min(1, Math.sqrt(16e6 / (W * H)));       // stay under phone canvas limits
  const map = canvasOf(W * f, H * f), g = map.getContext('2d');
  for (const { s, p } of placed) {
    const t = canvasOf(s.band.width, s.band.height), tg = t.getContext('2d');
    tg.drawImage(s.band, 0, 0);
    for (const m of s.masks || []) tg.clearRect(m.x0, m.y0, m.x1 - m.x0, m.y1 - m.y0);
    g.drawImage(t, (p.x - minx) * f, (p.y - miny) * f, t.width * f, t.height * f);
  }
  let cuts = [];
  try { cuts = findCuts(map); } catch (e) { cuts = []; }
  g.globalCompositeOperation = 'destination-over'; g.fillStyle = '#ffffff'; g.fillRect(0, 0, map.width, map.height);
  g.globalCompositeOperation = 'source-over';
  try { paintSeams(map); } catch (e) { /* the route planner skips them anyway */ }
  return { map, minx, miny, f, cuts };
}
// Paint out the lines a screenshot's edge leaves on the map (findSeams), with the floor beside them,
// along with the white edge of the app's header that often runs right next to one.
function paintSeams(c) {
  const W = c.width, H = c.height, g = c.getContext('2d', { willReadFrequently: true }), img = g.getImageData(0, 0, W, H);
  const n = cleanSeams(img.data, W, H);
  if (n) g.putImageData(img, 0, 0);
  return n;
}
function cleanSeams(d, W, H) {
  const seam = findSeams(d, W, H), L = i => (d[i * 4] + d[i * 4 + 1] + d[i * 4 + 2]) / 3;
  let n = 0;
  const fix = (kind, lines, len, at) => {         // at(a, t): the pixel t steps across line a
    for (let a = 0; a < lines; a++) for (let t = 0; t < len;) {
      if (!(seam[at(a, t)] & kind)) { t++; continue; }
      let e = t; while (e < len && seam[at(a, e)] & kind) e++;
      let s0 = t, s1 = e;
      while (s0 > 0 && t - s0 < 3 && L(at(a, s0 - 1)) >= 252) s0--;
      while (s1 < len - 1 && s1 - e < 3 && L(at(a, s1)) >= 252) s1++;
      const ok = k => k >= 0 && k < len && L(at(a, k)) >= 240, side = [s0 - 1, s1];
      const src = side.find(k => ok(k) && L(at(a, k)) < 252) ?? side.find(ok);
      if (src !== undefined) {
        const q = at(a, src) * 4;
        for (let k = s0; k < s1; k++) { const p = at(a, k) * 4; d[p] = d[q]; d[p + 1] = d[q + 1]; d[p + 2] = d[q + 2]; d[p + 3] = 255; n++; }
      }
      t = e;
    }
  };
  fix(4, W, H, (x, y) => y * W + x);
  fix(8, H, W, (y, x) => y * W + x);
  return n;
}
// Store floor or shelves that run into a part no screenshot covers (or off the map's edge) mean a piece is missing.
function findCuts(map) {
  const q = 4, w = Math.max(1, Math.round(map.width / q)), h = Math.max(1, Math.round(map.height / q)), N = w * h;
  const c = canvasOf(w, h), g = c.getContext('2d', { willReadFrequently: true });
  g.imageSmoothingEnabled = true; g.drawImage(map, 0, 0, w, h);
  const d = g.getImageData(0, 0, w, h).data, cov = new Uint8Array(N), store = new Uint8Array(N);
  let sx0 = w, sx1 = 0, sy0 = h, sy1 = 0;
  for (let i = 0, p = 0; i < N; i++, p += 4) {
    if (d[p + 3] < 128) continue;
    cov[i] = 1;
    if (d[p] + d[p + 1] + d[p + 2] < 3 * 251) { store[i] = 1; const x = i % w, y = (i - x) / w; if (x < sx0) sx0 = x; if (x > sx1) sx1 = x; if (y < sy0) sy0 = y; if (y > sy1) sy1 = y; }
  }
  // A small uncovered hole with screenshot all around it is where a button was cut out, not a piece of store
  // nobody photographed: count it as covered.
  {
    const out = new Uint8Array(N), q2 = [];
    for (let x = 0; x < w; x++) for (const y of [0, h - 1]) { const i = y * w + x; if (!cov[i] && !out[i]) { out[i] = 1; q2.push(i); } }
    for (let y = 0; y < h; y++) for (const x of [0, w - 1]) { const i = y * w + x; if (!cov[i] && !out[i]) { out[i] = 1; q2.push(i); } }
    for (let t = 0; t < q2.length; t++) {
      const i = q2[t], x = i % w, y = (i - x) / w;
      for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < h - 1 ? i + w : -1]) if (j >= 0 && !cov[j] && !out[j]) { out[j] = 1; q2.push(j); }
    }
    const seen = new Uint8Array(N), maxHole = Math.max(400, Math.round(110000 / (q * q)));   // about 330 x 330 map pixels
    for (let i0 = 0; i0 < N; i0++) {
      if (cov[i0] || out[i0] || seen[i0]) continue;
      const comp = [i0]; seen[i0] = 1;
      for (let t = 0; t < comp.length; t++) {
        const i = comp[t], x = i % w, y = (i - x) / w;
        for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < h - 1 ? i + w : -1]) if (j >= 0 && !cov[j] && !out[j] && !seen[j]) { seen[j] = 1; comp.push(j); }
      }
      if (comp.length <= maxHole) for (const i of comp) cov[i] = 2;
    }
  }
  const open = (x, y) => x < 0 || y < 0 || x >= w || y >= h || !cov[y * w + x];
  const flag = new Uint8Array(N), lum = i => (d[i * 4] + d[i * 4 + 1] + d[i * 4 + 2]) / 3;
  // store floor is one flat grey; a shadow fades from grey to white
  const flat = i => { const x = i % w, v = lum(i); let k = 0, n = 0; for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w]) { if (j < 0 || j >= N || cov[j] !== 1) continue; n++; if (Math.abs(lum(j) - v) <= 3) k++; } return n > 0 && k * 2 >= n; };
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    if (!store[i]) continue;
    let near = false, front = false;            // front: the first store pixel in from the uncovered side
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      if (open(x + dx, y + dy)) near = front = true;
      else if (open(x + 2 * dx, y + 2 * dy)) { near = true; if (!store[(y + dy) * w + x + dx]) front = true; }
    }
    if (!near) continue;
    let st = 0, cv = 0;                         // mostly store around it, not a thin line next to white
    for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) { const xx = x + dx, yy = y + dy; if (!open(xx, yy)) { cv++; st += store[yy * w + xx]; } }
    if (cv && st / cv >= 0.6) flag[i] = front ? 2 : 1;
  }
  // report by thirds of the store, so a long cut along one side reads as top left, top, top right
  const cells = new Map();
  for (let i = 0; i < N; i++) {
    if (!flag[i]) continue;
    const x = i % w, y = (i - x) / w;
    const cx = Math.min(2, Math.max(0, Math.floor(3 * (x - sx0) / Math.max(1, sx1 - sx0 + 1)))), cy = Math.min(2, Math.max(0, Math.floor(3 * (y - sy0) / Math.max(1, sy1 - sy0 + 1))));
    const k = cy * 3 + cx, c = cells.get(k) || { n: 0, x0: w, x1: 0, y0: h, y1: 0, floor: 0, wall: 0 };
    c.n++; if (x < c.x0) c.x0 = x; if (x > c.x1) c.x1 = x; if (y < c.y0) c.y0 = y; if (y > c.y1) c.y1 = y;
    if (flag[i] === 2) { const v = lum(i); if (v >= 236 && v <= 250 && flat(i)) c.floor++; else if (v <= 222) c.wall++; }
    cells.set(k, c);
  }
  const names = ['top left', 'top', 'top right', 'left side', 'middle', 'right side', 'bottom left', 'bottom', 'bottom right'], out = [];
  for (const [k, c] of [...cells.entries()].sort((a, b) => a[0] - b[0])) {
    if (c.n < 8) continue;                     // under ~30 px of cut edge is noise
    if (c.floor < c.wall || c.floor < 4) continue;   // the outer wall itself sits at the edge, or no real floor: the store is closed there
    out.push({ r: [c.x0 * q, c.y0 * q, (c.x1 + 1) * q, (c.y1 + 1) * q], where: names[k], n: c.n });
  }
  return out;
}
function overlapDiff(a, b, dx, dy) {           // mean grey difference where band b (shifted by dx,dy) overlaps band a
  const x0 = Math.max(0, Math.round(dx)), y0 = Math.max(0, Math.round(dy));
  const x1 = Math.min(a.band.width, Math.round(dx + b.band.width)), y1 = Math.min(a.band.height, Math.round(dy + b.band.height));
  if (x1 - x0 < 20 || y1 - y0 < 20) return null;
  const da = a.band.getContext('2d').getImageData(x0, y0, x1 - x0, y1 - y0).data;
  const db = b.band.getContext('2d').getImageData(x0 - Math.round(dx), y0 - Math.round(dy), x1 - x0, y1 - y0).data;
  let sum = 0, cnt = 0;
  for (let y = 0; y < y1 - y0; y += 4) for (let x = 0; x < x1 - x0; x += 4) {
    if (inRects(a.masks, x + x0, y + y0) || inRects(b.masks, x + x0 - dx, y + y0 - dy)) continue;
    const i = (y * (x1 - x0) + x) * 4;
    sum += Math.abs(da[i] - db[i]) + Math.abs(da[i + 1] - db[i + 1]) + Math.abs(da[i + 2] - db[i + 2]); cnt += 3;
  }
  return cnt ? sum / cnt : null;
}
function cmpRank(a, b) { for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i]; return 0; }
function codeTable(hits) {
  const pc = {};
  for (const c of new Set(hits.map(h => h.code))) pc[pre(c)] = (pc[pre(c)] || 0) + 1;
  const spots = [];
  for (const h of hits) {
    let s = spots.find(s => Math.abs(s.x - h.x) <= 6 && Math.abs(s.y - h.y) <= 6);
    if (!s) { s = { x: h.x, y: h.y, reads: [] }; spots.push(s); }
    s.reads.push(h);
  }
  const winners = {};
  for (const s of spots) {
    const tally = {};
    for (const r of s.reads) tally[r.code] = (tally[r.code] || 0) + 1;
    const rank = c => [pc[pre(c)] > 1 ? 1 : 0, tally[c], pc[pre(c)], c.length];  // a one-off prefix loses to a real run
    const best = Object.keys(tally).sort((a, b) => cmpRank(rank(b), rank(a)))[0];
    (winners[best] = winners[best] || []).push(s.reads.filter(r => r.code === best));
  }
  const rows = [];
  for (const [code, groups] of Object.entries(winners)) {
    groups.sort((a, b) => b.length - a.length);
    if (groups.length > 1) {                // a code read at two spots belongs next to its numeric neighbours
      const p = pre(code), n = num(code), sams = SAMS_RE.test(code);
      const nb = (sams ? [secOf(code) - 1, secOf(code) + 1].map(k => winners[aisleOf(code) + '-' + k]) : [n - 2, n + 2].map(k => winners[p + k])).filter(Boolean).map(g => g[0][0]);
      if (nb.length) { const d = g => Math.min(...nb.map(r => Math.abs(g[0].x - r.x) + Math.abs(g[0].y - r.y))); groups.sort((a, b) => d(a) - d(b)); }
      else {
        const same = Object.keys(winners).filter(k => k !== code && pre(k) === p).map(k => winners[k][0][0]);
        const lined = g => same.filter(r => Math.abs(r.x - g[0].x) <= 25 || Math.abs(r.y - g[0].y) <= 25).length;
        groups.sort((a, b) => lined(b) - lined(a) || b.length - a.length);
      }
    }
    const g = groups[0];
    rows.push({ c: code, x: mean(g.map(r => r.x)), y: mean(g.map(r => r.y)), st: g.every(r => r.fixed) ? 'i' : 'r' });
  }
  return rows;
}
// A Sam's Club label sits a section's width from the labels a section or two before and after it, whether its aisle
// runs in a straight row or turns back along the other side of a small block (D15-1 to D15-4, then D15-5 to D15-8
// above them). A row can also jump a cross aisle between two sections, so a neighbour straight along the row a few
// sections' widths further on fits too. A label well away from every such neighbour was misread (F6-3 read as F8-3),
// so it goes, and no item is sent there. Labels with nothing read near them in section order are kept. Returns how many went.
function samsTidy(rows) {
  const by = {}, drop = new Set();
  for (const r of rows) (by[aisleOf(r.c)] = by[aisleOf(r.c)] || []).push(r);
  const steps = [];
  for (const list of Object.values(by)) {
    const at = new Map(list.map(r => [secOf(r.c), r]));
    for (const r of list) { const n = at.get(secOf(r.c) + 1); if (n) steps.push(Math.hypot(n.x - r.x, n.y - r.y)); }
  }
  if (!steps.length) return 0;
  const step = median(steps);
  for (const list of Object.values(by)) {
    const near = r => list.filter(o => o !== r && Math.abs(secOf(o.c) - secOf(r.c)) <= 2);
    const fits = (r, o) => {
      const dk = Math.abs(secOf(o.c) - secOf(r.c)), dx = Math.abs(o.x - r.x), dy = Math.abs(o.y - r.y);
      return Math.hypot(dx, dy) <= (dk + 0.6) * step || (Math.min(dx, dy) <= 0.35 * step && Math.max(dx, dy) <= (dk + 3) * step);
    };
    const backed = new Set(list.filter(r => near(r).some(o => fits(r, o))));
    // a lone label goes only when a neighbour that does fit its row says it's out of place
    for (const r of list) if (!backed.has(r) && near(r).some(o => backed.has(o))) drop.add(r);
  }
  for (let i = rows.length - 1; i >= 0; i--) if (drop.has(rows[i])) rows.splice(i, 1);
  return drop.size;
}
async function lookFor(code, x, y, rx = 90, ry = 40) {
  const src = state.map.src, S = 4;
  const x0 = Math.max(0, Math.round(x - rx)), y0 = Math.max(0, Math.round(y - ry));
  const x1 = Math.min(state.map.w, Math.round(x + rx)), y1 = Math.min(state.map.h, Math.round(y + ry));
  if (x1 - x0 < 8 || y1 - y0 < 8) return null;
  const c = canvasOf((x1 - x0) * S, (y1 - y0) * S), g = c.getContext('2d');
  g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high';
  g.drawImage(src, x0, y0, x1 - x0, y1 - y0, 0, 0, c.width, c.height);
  const reads = [];
  for (const [worker, thr] of [[ocrF, null], [ocrB, null], [ocrF, 170], [ocrB, 170]]) {
    const words = await readWords(thr ? scaled(c, 1, thr) : c, worker);
    for (const w of words) reads.push({ t: w.t, x: x0 + w.x / S, y: y0 + w.y / S });
    const exact = reads.filter(r => r.t === code || (code[0] === 'I' && r.t[0] === '1' && 'I' + r.t.slice(1) === code));
    if (exact.length) {
      exact.sort((a, b) => (Math.abs(a.x - x) + Math.abs(a.y - y)) - (Math.abs(b.x - x) + Math.abs(b.y - y)));
      return { x: exact[0].x, y: exact[0].y, kind: 's' };
    }
  }
  // The reader often merges narrow 1s (A11 -> "A1", A1 -> "A"): accept a partial reading only right where the code should be
  for (const r of reads) {
    if (r.t && code.startsWith(r.t) && (r.t.length >= 2 || !/\d$/.test(r.t)) && Math.abs(r.x - x) <= 20 && Math.abs(r.y - y) <= 20) return { x: r.x, y: r.y, kind: 'p' };
  }
  return null;
}
// ---------- which way each labelled shelf runs, and runs of shelves that point the same way ----------
// axis 'h': the shelf runs left-right, so section 1 is at its left or right end; 'v': up-down; 'x': a small box or unclear.
function measureShelves(codes, fixes = {}) {
  if (!state.map) return {};
  isShelf(0, 0);                                         // loads the map's pixels
  const W = mapPix.w, H = mapPix.h, d = mapPix.d;
  const shelf = i => { const p = i * 4, r = d[p], g = d[p + 1], b = d[p + 2], v = (r + g + b) / 3; return v >= 205 && v <= 236 && Math.max(r, g, b) - Math.min(r, g, b) < 12; };
  const comp = new Uint16Array(W * H), comps = [null], frames = new Set();   // pixel -> piece of shelf, filled as needed
  let outlineMed = 70;                                   // set from the label spacing below, before any shelf is filled
  const fill = i0 => {
    if (comp[i0]) return comps[comp[i0]];
    if (comps.length > 65000) return null;
    const id = comps.length; comps.push(null);
    const q = [i0]; comp[i0] = id;
    let x0 = W, x1 = 0, y0 = H, y1 = 0, big = false;
    for (let t = 0; t < q.length; t++) {
      const i = q[t], x = i % W, y = (i - x) / W;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (q.length > 60000 || x1 - x0 > W * 0.4 || y1 - y0 > H * 0.4) { big = true; break; }
      if (x > 0 && !comp[i - 1] && shelf(i - 1)) { comp[i - 1] = id; q.push(i - 1); }
      if (x < W - 1 && !comp[i + 1] && shelf(i + 1)) { comp[i + 1] = id; q.push(i + 1); }
      if (y > 0 && !comp[i - W] && shelf(i - W)) { comp[i - W] = id; q.push(i - W); }
      if (y < H - 1 && !comp[i + W] && shelf(i + W)) { comp[i + W] = id; q.push(i + W); }
    }
    comps[id] = big || q.length < 40 ? null : [x0, y0, x1 + 1, y1 + 1];   // under 40 px: the inside of a letter
    // A hollow outline (the store's outer wall round a garden centre, a department's border) spans more than any single
    // shelf could in both directions yet fills little of its box. A label on it gets only the straight stretch under it.
    const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
    if (comps[id] && Math.min(bw, bh) >= 4 * outlineMed && q.length < 0.35 * bw * bh) { comps[id] = null; frames.add(id); }
    return comps[id];
  };
  const straight = i0 => {                               // the straight stretch of an outline through one pixel
    const id = comp[i0], x = i0 % W, y = (i0 - x) / W, on = (X, Y) => X >= 0 && Y >= 0 && X < W && Y < H && comp[Y * W + X] === id;
    let l = x, r = x, t = y, b = y;
    while (on(l - 1, y)) l--; while (on(r + 1, y)) r++; while (on(x, t - 1)) t--; while (on(x, b + 1)) b++;
    if (b - t >= r - l) {                                // runs up and down: as thick as the outline is across here
      let a = x, c = x; for (let Y = t; Y <= b; Y += Math.max(1, (b - t) >> 4)) { let xl = x, xr = x; while (on(xl - 1, Y)) xl--; while (on(xr + 1, Y)) xr++; if (xr - xl < 3 * (r - l + 1)) { a = Math.min(a, xl); c = Math.max(c, xr); } }
      return [a, t, c + 1, b + 1];
    }
    let a = y, c = y; for (let X = l; X <= r; X += Math.max(1, (r - l) >> 4)) { let yt = y, yb = y; while (on(X, yt - 1)) yt--; while (on(X, yb + 1)) yb++; if (yb - yt < 3 * (b - t + 1)) { a = Math.min(a, yt); c = Math.max(c, yb); } }
    return [l, a, r + 1, c + 1];
  };
  const at = (x, y) => {                                 // the shelf a label sits on, skipping bits inside the letters
    x = Math.round(x); y = Math.round(y);
    const cands = [];
    for (let dy = -30; dy <= 30; dy += 2) for (let dx = -44; dx <= 44; dx += 2) {
      const X = x + dx, Y = y + dy;
      if (X >= 0 && Y >= 0 && X < W && Y < H && shelf(Y * W + X)) cands.push([dx * dx + 2 * dy * dy, Y * W + X]);
    }
    cands.sort((a, b) => a[0] - b[0]);
    for (const [, i] of cands) { const r = fill(i); if (r) return r; if (frames.has(comp[i])) return straight(i); }
    return null;
  };
  const list = codes.filter(r => !isNaN(num(r.c)));
  const steps = [];
  const byPre = {};
  for (const r of list) (byPre[pre(r.c)] = byPre[pre(r.c)] || []).push(r);
  for (const rs of Object.values(byPre)) { rs.sort((a, b) => num(a.c) - num(b.c)); for (let i = 1; i < rs.length; i++) if (num(rs[i].c) - num(rs[i - 1].c) === 2) steps.push(Math.abs(rs[i].x - rs[i - 1].x) + Math.abs(rs[i].y - rs[i - 1].y)); }
  steps.sort((a, b) => a - b);
  const med = steps.length ? steps[steps.length >> 1] : 70;
  outlineMed = med;
  const own = {};
  for (const r of list) own[r.c] = fixes[r.c] || at(r.x, r.y);
  const shape = r => { const w = r[2] - r[0], h = r[3] - r[1]; return w >= 1.6 * h ? 'h' : h >= 1.6 * w ? 'v' : 'x'; };
  // a piece that is another label's shelf, or continues one in a straight line
  const ownedByOther = (c, n) => {
    for (const [k, o] of Object.entries(own)) {
      if (k === c || !o) continue;
      if (o[0] === n[0] && o[1] === n[1] && o[2] === n[2] && o[3] === n[3]) return true;
      const ow = o[2] - o[0], oh = o[3] - o[1], nw = n[2] - n[0], nh = n[3] - n[1];
      if (ow >= 1.6 * oh && Math.min(o[3], n[3]) - Math.max(o[1], n[1]) >= 0.7 * Math.min(oh, nh) && Math.max(n[0] - o[2], o[0] - n[2]) <= Math.max(2 * oh, 40)) return true;
      if (oh >= 1.6 * ow && Math.min(o[2], n[2]) - Math.max(o[0], n[0]) >= 0.7 * Math.min(ow, nw) && Math.max(n[1] - o[3], o[1] - n[3]) <= Math.max(2 * ow, 40)) return true;
    }
    return false;
  };
  const out = {}, claims = [];
  for (const r of list) {
    const box = own[r.c];
    if (fixes[r.c]) { out[r.c] = { r: fixes[r.c], o: shape(fixes[r.c]) }; continue; }     // a shelf you drew by hand
    if (!box) { out[r.c] = { r: [r.x - 12, r.y - 8, r.x + 12, r.y + 8], o: 'x' }; continue; }
    const o = shape(box), bw = box[2] - box[0], bh = box[3] - box[1];
    out[r.c] = { r: box, o };
    if (o !== 'x' && Math.max(bw, bh) >= 0.6 * med) continue;
    // A small box at the end of a row (an end cap with the label on it) belongs to the long shelf it touches.
    // Look across the whole box, not one line through its middle: shelves are drawn with thin white seams.
    const reach = Math.round(Math.max(bw, bh) * 1.5) + 12;
    let best = null;
    for (const dir of ['right', 'left', 'down', 'up']) {
      const along = dir === 'right' || dir === 'left';
      for (const f of [0.2, 0.35, 0.5, 0.65, 0.8]) {
        const cx = Math.round(box[0] + bw * f), cy = Math.round(box[1] + bh * f);
        for (let k = 0; k < reach; k++) {
          const [X, Y] = dir === 'right' ? [box[2] - 1 + k, cy] : dir === 'left' ? [box[0] - k, cy] : dir === 'down' ? [cx, box[3] - 1 + k] : [cx, box[1] - k];
          if (X < 0 || Y < 0 || X >= W || Y >= H) break;
          const i = Y * W + X;
          if (!shelf(i)) continue;
          const n = fill(i);
          if (!n || (n[0] === box[0] && n[1] === box[1] && n[2] === box[2] && n[3] === box[3])) continue;   // still on the box itself
          if (ownedByOther(r.c, n)) break;
          const nw = n[2] - n[0], nh = n[3] - n[1];
          const gap = dir === 'right' ? n[0] - box[2] : dir === 'left' ? box[0] - n[2] : dir === 'down' ? n[1] - box[3] : box[1] - n[3];
          const thick = along ? nh : nw, len = along ? nw : nh;
          const side = along ? Math.min(box[3], n[3]) - Math.max(box[1], n[1]) : Math.min(box[2], n[2]) - Math.max(box[0], n[0]);
          // long, running away from the box and lined up with it
          if (len >= 2 * thick && side >= 0.5 * (along ? bh : bw)) {
            const u = [Math.min(box[0], n[0]), Math.min(box[1], n[1]), Math.max(box[2], n[2]), Math.max(box[3], n[3])];
            const c = { o: along ? 'h' : 'v', r: u, len, gap: Math.max(0, gap), key: n.join(',') };
            if (!best || c.gap < best.gap - 2 || (Math.abs(c.gap - best.gap) <= 2 && c.len > best.len)) best = c;
          }
          break;
        }
      }
    }
    if (best) claims.push({ c: r.c, ...best });
  }
  // two labels reaching for the same shelf: it goes to the one right at its end
  claims.sort((a, b) => a.gap - b.gap || b.len - a.len);
  const taken = new Set();
  for (const cl of claims) { if (taken.has(cl.key)) continue; taken.add(cl.key); out[cl.c] = { r: cl.r, o: cl.o }; }
  out._med = med;
  return out;
}
function detectBlocks(codes, turn = {}, fixes = {}) {
  const S = measureShelves(codes, fixes), med = S._med || 70;
  for (const [c, o] of Object.entries(turn)) if (S[c] && (o === 'h' || o === 'v')) S[c].o = o;   // your corrections
  const P = {};
  for (const r of codes) P[r.c] = r;
  const span = (a, b, c) => {                            // is label c inside the stretch from shelf a to shelf b
    const ra = S[a].r, rb = S[b].r, p = P[c];
    return p.x >= Math.min(ra[0], rb[0]) - med && p.x <= Math.max(ra[2], rb[2]) + med && p.y >= Math.min(ra[1], rb[1]) - med && p.y <= Math.max(ra[3], rb[3]) + med;
  };
  const blocked = (r1, r2, o) => {                       // a labelled shelf running the other way sits between them
    const other = o === 'h' ? 'v' : 'h';
    const [x0, x1, y0, y1] = o === 'h' ? [Math.max(r1[0], r2[0]), Math.min(r1[2], r2[2]), Math.min(r1[3], r2[3]), Math.max(r1[1], r2[1])]
      : [Math.min(r1[2], r2[2]), Math.max(r1[0], r2[0]), Math.max(r1[1], r2[1]), Math.min(r1[3], r2[3])];
    for (const [c, s] of Object.entries(S)) if (c !== '_med' && s.o === other && s.r[0] < x1 && s.r[2] > x0 && s.r[1] < y1 && s.r[3] > y0) return true;
    return false;
  };
  const joins = (a, b) => {
    const s1 = S[a], s2 = S[b];
    if (s1.o !== s2.o) return false;
    if (s1.o === 'x') return Math.abs(P[a].x - P[b].x) + Math.abs(P[a].y - P[b].y) <= 2.5 * med;
    const r1 = s1.r, r2 = s2.r;
    const [ov, gap, len] = s1.o === 'h' ? [Math.min(r1[2], r2[2]) - Math.max(r1[0], r2[0]), Math.max(r1[1], r2[1]) - Math.min(r1[3], r2[3]), Math.min(r1[2] - r1[0], r2[2] - r2[0])]
      : [Math.min(r1[3], r2[3]) - Math.max(r1[1], r2[1]), Math.max(r1[0], r2[0]) - Math.min(r1[2], r2[2]), Math.min(r1[3] - r1[1], r2[3] - r2[1])];
    return ov >= 0.4 * len && gap <= 2.5 * med && !blocked(r1, r2, s1.o);
  };
  const byPre = {};
  for (const r of codes) if (S[r.c]) (byPre[pre(r.c)] = byPre[pre(r.c)] || []).push(r.c);
  const groups = [];
  for (const cs of Object.values(byPre)) {
    cs.sort((a, b) => num(a) - num(b));
    let cur = [cs[0]];
    for (let i = 1; i < cs.length;) {
      const c = cs[i], last = cur[cur.length - 1];
      if (num(c) - num(last) <= 4 && joins(last, c)) { cur.push(c); i++; continue; }
      const n = cs[i + 1], o = (cur.map(k => S[k].o).find(v => v !== 'x')) || 'x';
      if (n) {
        // a small unclear box between two shelves of this run joins it
        const lastClear = [...cur].reverse().find(k => S[k].o !== 'x');
        if (o !== 'x' && S[c].o === 'x' && lastClear && S[n].o === o && num(n) - num(lastClear) <= 8 && span(lastClear, n, c) && joins(lastClear, n)) { S[c] = { ...S[c], o }; cur.push(c, n); i += 2; continue; }
        // a stray label somewhere else on the map doesn't split the run
        if (num(n) - num(last) <= 8 && !span(last, n, c) && joins(last, n)) { groups.push([c]); cur.push(n); i += 2; continue; }
      }
      groups.push(cur); cur = [c]; i++;
    }
    groups.push(cur);
  }
  return groups.map(g => {
    const o = (g.map(k => S[k].o).find(v => v !== 'x')) || 'x';
    return { id: g[0] + '-' + g[g.length - 1], prefix: pre(g[0]), codes: g, axis: o, start: null, shelves: Object.fromEntries(g.map(k => [k, S[k].r.map(Math.round)])) };
  }).sort((a, b) => a.prefix.localeCompare(b.prefix) || num(a.codes[0]) - num(b.codes[0]));
}
const blockSig = codes => codes.filter(r => !isNaN(num(r.c)) && !SAMS_RE.test(r.c)).map(r => `${r.c}:${Math.round(r.x / 4)},${Math.round(r.y / 4)}`).sort().join(' ');
const fitsEnd = (axis, st) => axis === 'x' || (axis === 'h' ? st === 'left' || st === 'right' : st === 'top' || st === 'bottom');
// group again (after reopening an older save, placing codes or turning a run), keeping each answer that still fits
function upgradeBlocks() {          // saves from before shelves were measured get grouped again once
  if (state.marks.blocksV === BLOCKS_V || !state.marks.codes.length) return null;
  try { const r = regroup(); if (r.had) state.regrouped = r; return r; } catch (e) { return null; }
}
function regroup() {
  const m = state.marks, was = new Map();
  if (isSams()) { m.blocks = []; m.blocksV = BLOCKS_V; m.blocksSig = blockSig(m.codes); return { kept: 0, had: false }; }   // no shelves to group: every section is labelled
  for (const b of m.blocks) if (b.start) for (const c of b.codes) was.set(c, b.start);
  const blocks = detectBlocks(m.codes, m.turn || {}, m.shelfFix || {});
  let kept = 0;
  for (const b of blocks) {
    const votes = {};
    for (const c of b.codes) { const st = was.get(c); if (st && fitsEnd(b.axis, st)) votes[st] = (votes[st] || 0) + 1; }
    const best = Object.entries(votes).sort((a, b2) => b2[1] - a[1])[0];
    if (best) { b.start = best[0]; if (b.axis === 'h' || b.axis === 'v') kept++; }
  }
  m.blocks = blocks; m.blocksV = BLOCKS_V; m.blocksSig = blockSig(m.codes);
  return { kept, had: was.size > 0 };
}
async function buildMap() {
  const shots = state.shots;
  if (shots.length < 2) { flash('Add at least two zoomed-in screenshots'); return; }
  state.build = { running: true, phase: '', pct: 0, notes: [] };
  renderPanel();
  const set = (phase, pct) => { state.build.phase = phase; if (pct !== undefined) state.build.pct = pct; renderProgress(); };
  const T = { start: performance.now() }; if (window.__sfs) window.__sfs.timing = T;
  const oldAsset = state.map && state.map.asset;
  try {
    findLayouts();
    await getOcr(p => set(p, 2));
    T.engine = Math.round(performance.now() - T.start);
    let found = '';                                  // the store's name, from the title above the map
    try {
      const s0 = shots[0], h = Math.max(10, bandRect(s0).y);
      const strip = canvasOf(s0.w, h); strip.getContext('2d').drawImage(s0.img, 0, 0, s0.w, h, 0, 0, s0.w, h);
      const words = (await readWords(scaled(strip, 2), ocrB)).filter(w => w.c > 60 && /^[A-Za-z][A-Za-z.'&-]*$/.test(w.t));
      const rowY = words.find(w => w.t === 'Map');
      if (rowY) {
        const line = words.filter(w => Math.abs(w.y - rowY.y) < 24 && w.x < rowY.x).sort((a, b) => a.x - b.x).map(w => w.t).join(' ');
        if (line.length > 2) found = line;
      }
    } catch (e) { /* the name is only a suggestion */ }
    let pinned = 0, sams = null;                     // sams: a Sam's Club map, told by the first labels read
    for (let k = 0; k < shots.length; k++) {
      const s = shots[k];
      s.band = bandCanvas(s); s.masks = maskRects(s); s.bad = false;
      if (removePins(s.band)) pinned++;
      const base = 5 + (k / shots.length) * 75, span = 75 / shots.length;
      set(`Reading screenshot ${k + 1} of ${shots.length}`, base);
      if (sams) { s.r1 = await readSams(s); s.r2 = s.r3 = s.r4 = []; continue; }
      let done = 0;
      const tick = () => set(`Reading screenshot ${k + 1} of ${shots.length}`, base + span * (++done) / 3);
      const c2 = scaled(s.band, 2);
      const [r1, [r2, r3]] = await Promise.all([
        readWords(c2, ocrB).then(w => { tick(); return w; }),
        (async () => { const a = await readWords(c2, ocrF); tick(); const b = await readWords(scaled(s.band, 3, 170), ocrF); tick(); return [a, b]; })(),
      ]);
      s.r1 = codesFromWords(r1, 2, s.masks); s.r2 = codesFromWords(r2, 2, s.masks); s.r3 = codesFromWords(r3, 3, s.masks); s.r4 = [];
      if (new Set([...s.r1, ...s.r2, ...s.r3].map(r => r.code)).size < 6) {   // mostly white space: read again with the floor whitened
        const flat = scaled(flatten(s.band), 2);
        const [f1, f2] = await Promise.all([readWords(flat, ocrB), readWords(flat, ocrF)]);
        s.r4 = [...codesFromWords(f1, 2, s.masks), ...codesFromWords(f2, 2, s.masks)];
      }
      if (sams === null) {
        const all = [...s.r1, ...s.r2, ...s.r3, ...s.r4], ds = new Set(all.filter(r => r.sams).map(r => r.code)).size, ws = new Set(all.filter(r => !r.sams).map(r => r.code)).size;
        if (ds + ws >= 3) sams = ds > ws;
        if (sams) for (let j = 0; j <= k; j++) { set(`Reading screenshot ${j + 1} of ${shots.length} again`, base); shots[j].r1 = await readSams(shots[j]); shots[j].r2 = shots[j].r3 = shots[j].r4 = []; }
      }
    }
    sams = !!sams;
    for (const s of shots) {                         // a Walmart map keeps only Walmart codes, and the other way round
      for (const key of ['r1', 'r2', 'r3', 'r4']) s[key] = s[key].filter(r => !!r.sams === sams);
      s.clean = uniqueClean([...s.r1, ...s.r2, ...s.r3, ...s.r4]);
    }
    ocrProgress = null;
    T.reading = Math.round(performance.now() - T.start);
    set('Lining up the screenshots', 82);
    const { pos, edges, worst } = stitch(shots, { pixels: sams });
    const unplaced = shots.map((s, k) => pos[k] ? null : k).filter(k => k !== null);
    unplaced.forEach(k => { shots[k].bad = true; });
    if (shots.length - unplaced.length < 1) throw new Error('None of the screenshots share aisle labels. Zoom in further and overlap each shot with the last.');
    const flagged = [];
    for (const e of edges) if (pos[e.i] && pos[e.j] && e.n >= 3) {
      const d = overlapDiff(shots[e.i], shots[e.j], pos[e.j].x - pos[e.i].x, pos[e.j].y - pos[e.i].y);
      if (d !== null && d > 8) flagged.push(e.j + 1);
    }
    const { map, minx, miny, f, cuts } = compose(shots, pos);
    let buttons = 0;
    try { buttons = cleanButtons(map); } catch (e) { /* a leftover button is only cosmetic */ }
    setMap({ src: map, w: map.width, h: map.height, asset: null, clean: 1, built: Date.now() });
    // every reading from both passes, placed on the stitched map
    const hits = [];
    shots.forEach((s, k) => {
      if (!pos[k]) return;
      const seen = new Set();
      for (const r of [...s.r1, ...s.r2, ...s.r3, ...s.r4]) {
        const key = r.code + '|' + Math.round(r.x / 6) + '|' + Math.round(r.y / 6);
        if (seen.has(key)) continue; seen.add(key);
        hits.push({ code: r.code, x: (r.x + pos[k].x - minx) * f, y: (r.y + pos[k].y - miny) * f, fixed: r.fixed });
      }
    });
    const rows = codeTable(hits), review = [];
    const tidied = sams ? samsTidy(rows) : 0;       // a Sam's Club map labels every section, so there are no gaps to look for
    const have = new Map(rows.map(r => [r.c, r]));
    if (!sams) {
    set('Taking a second look at gaps', 88);
    await Promise.all([ocrB.setParameters({ tessedit_char_whitelist: WHITELIST }), ocrF.setParameters({ tessedit_char_whitelist: WHITELIST })]);
    const byPre = {};
    for (const r of rows) (byPre[pre(r.c)] = byPre[pre(r.c)] || []).push(r);
    const targets = [];
    for (const [p, list] of Object.entries(byPre)) {
      if (list.length < 3) continue;                      // a one-off prefix is more likely a misread than a run
      const odd = list.filter(r => num(r.c) % 2).sort((a, b) => num(a.c) - num(b.c));
      for (let i = 1; i < odd.length; i++) {
        const a = odd[i - 1], b = odd[i], steps = (num(b.c) - num(a.c)) / 2;
        for (let k = 1; k < steps; k++) {
          const aligned = Math.abs(a.x - b.x) <= 25 || Math.abs(a.y - b.y) <= 25;
          targets.push({ c: p + (num(a.c) + 2 * k), guess: aligned ? { x: a.x + (b.x - a.x) * k / steps, y: a.y + (b.y - a.y) * k / steps } : null });
        }
      }
      if (odd.length && num(odd[0].c) > 1) for (let n = 1; n < num(odd[0].c); n += 2) targets.push({ c: p + n, guess: null });
    }
    const stepGuess = c => {
      const p = pre(c), n = num(c), g = k => have.get(p + k);
      if (g(n + 2) && g(n + 4)) return { x: 2 * g(n + 2).x - g(n + 4).x, y: 2 * g(n + 2).y - g(n + 4).y };
      if (g(n - 2) && g(n - 4)) return { x: 2 * g(n - 2).x - g(n - 4).x, y: 2 * g(n - 2).y - g(n - 4).y };
      if (g(n - 2) && g(n + 2)) return { x: (g(n - 2).x + g(n + 2).x) / 2, y: (g(n - 2).y + g(n + 2).y) / 2 };
      return null;
    };
    targets.splice(80);                                     // keep the second look bounded
    const oneOff = rows.filter(r => byPre[pre(r.c)].length === 1 && !/^(RX|V|YY)$/.test(pre(r.c)));
    for (let t = 0; t < targets.length; t++) {
      const { c } = targets[t];
      set(`Second look: ${c} (${t + 1} of ${targets.length})`, 88 + 10 * t / Math.max(1, targets.length));
      if (have.has(c)) continue;
      // a lone code with the right number where this one belongs had its letter misread (D19 read as P19)
      const g0 = targets[t].guess || stepGuess(c);
      const mis = g0 && oneOff.find(r => num(r.c) === num(c) && rows.includes(r) && Math.hypot(r.x - g0.x, r.y - g0.y) <= 45);
      if (mis) { rows.splice(rows.indexOf(mis), 1); const r = { c, x: mis.x, y: mis.y, st: 'p' }; rows.push(r); have.set(c, r); continue; }
      let hit = null;
      if (targets[t].guess) hit = await lookFor(c, targets[t].guess.x, targets[t].guess.y);
      if (!hit) { const g = stepGuess(c); if (g) hit = (await lookFor(c, g.x, g.y, 140, 60)) || (await lookFor(c, g.x, g.y)); }
      if (hit) { const r = { c, x: hit.x, y: hit.y, st: hit.kind }; rows.push(r); have.set(c, r); }
      else review.push(c);
    }
    await Promise.all([ocrB.setParameters({ tessedit_char_whitelist: '' }), ocrF.setParameters({ tessedit_char_whitelist: '' })]);
    T.secondLook = Math.round(performance.now() - T.start); T.targets = targets.length;
    }
    rows.sort((a, b) => pre(a.c).localeCompare(pre(b.c)) || num(a.c) - num(b.c) || (secOf(a.c) || 0) - (secOf(b.c) || 0));
    state.marks = blankMarks();
    if (sams) state.marks.kind = 'sams';
    state.marks.codes = rows.map(r => ({ c: r.c, x: Math.round(r.x * 10) / 10, y: Math.round(r.y * 10) / 10, st: r.st }));
    state.marks.review = [...new Set(review)].filter(c => !have.has(c)).sort((a, b) => pre(a).localeCompare(pre(b)) || num(a) - num(b));
    state.marks.turn = {}; state.marks.blocks = sams ? [] : detectBlocks(state.marks.codes); state.marks.blocksV = BLOCKS_V; state.marks.blocksSig = blockSig(state.marks.codes);
    state.undo = [];
    // a rebuild of the open store replaces it; a different store becomes a new one
    const prev = state.store, same = prev.id && (!found || !prev.name || found.toLowerCase() === prev.name.toLowerCase());
    state.store = { id: same ? prev.id : null, name: found || (same ? prev.name : '') || '' };
    if (same && oldAsset) state.staleAssets.push(oldAsset);
    const auto = shots.every(s => state.crop.auto && s.auto);
    state.build = { running: false, done: true, placed: shots.length - unplaced.length, total: shots.length, unplaced: unplaced.map(k => k + 1), flagged: [...new Set(flagged)], worst, codes: rows.length, review: state.marks.review.length, w: map.width, h: map.height, scaled: f < 1, cuts, pinned, auto, buttons, sams, tidied };
    for (const s of shots) { s.band = null; }
    $('#empty').style.display = 'none';
    fit();
    renderSteps();
    renderPanel();
    scheduleSave(true);
  } catch (e) {
    console.error(e);
    state.build = { running: false, error: (e && e.message) || String(e) };
    renderPanel();
  }
}

// ---------- the map viewer ----------
const cv = $('#cv'), viewer = $('#viewer');
let raf = 0;
const draw = () => { if (!raf) raf = requestAnimationFrame(render); };
const ro = new ResizeObserver(() => { const r = viewer.getBoundingClientRect(), d = devicePixelRatio || 1; cv.width = Math.round(r.width * d); cv.height = Math.round(r.height * d); if (state.view.auto) fit(); else draw(); });
ro.observe(viewer);
const toMap = (sx, sy) => ({ x: (sx - state.view.tx) / state.view.s, y: (sy - state.view.ty) / state.view.s });
const toScreen = (x, y) => ({ x: x * state.view.s + state.view.tx, y: y * state.view.s + state.view.ty });
function fit() {
  if (!state.map) return;
  const r = viewer.getBoundingClientRect(), s = Math.min(r.width / state.map.w, r.height / state.map.h) * 0.96;
  state.view = { s, tx: (r.width - state.map.w * s) / 2, ty: (r.height - state.map.h * s) / 2, auto: true };
  draw();
}
function zoomAt(f, sx, sy) {
  const v = state.view, r = viewer.getBoundingClientRect();
  const minS = state.map ? Math.min(r.width / state.map.w, r.height / state.map.h) * 0.5 : 0.05;
  const s = Math.min(6, Math.max(minS, v.s * f)), k = s / v.s;
  v.tx = sx - (sx - v.tx) * k; v.ty = sy - (sy - v.ty) * k; v.s = s; v.auto = false; draw();
}
function centerOn(x, y, s) {
  const r = viewer.getBoundingClientRect(), v = state.view;
  if (s) v.s = s;
  v.tx = r.width / 2 - x * v.s; v.ty = r.height / 2 - y * v.s; v.auto = false; revealViewer(); draw();
}
function render() {
  raf = 0;
  const st = state.tab === 'maps' && state.editing ? state.step : state.tab === 'shop' ? 'shop' : '';
  const g = cv.getContext('2d'), d = devicePixelRatio || 1, v = state.view;
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.fillStyle = getComputedStyle(viewer).backgroundColor; g.fillRect(0, 0, cv.width, cv.height);
  if (!state.map) return;
  g.setTransform(d * v.s, 0, 0, d * v.s, d * v.tx, d * v.ty);
  g.imageSmoothingEnabled = v.s < 1.5;
  g.drawImage(state.map.src, 0, 0);
  const z = state.marks.zones, cell = z.cell;
  for (const [code, list] of Object.entries(z.cells)) {
    if (!list.size || st === 'shop') continue;
    g.fillStyle = zoneColor(code) + '66';
    for (const k of list) { const [i, j] = k.split(',').map(Number); g.fillRect(i * cell, j * cell, cell, cell); }
  }
  if (st === 'displays' && cell * v.s >= 6) {
    const a = toMap(0, 0), b = toMap(cv.width / d, cv.height / d);
    g.strokeStyle = 'rgba(12,13,14,.22)'; g.lineWidth = 1 / v.s; g.beginPath();
    for (let i = Math.max(0, Math.floor(a.x / cell)); i * cell <= Math.min(state.map.w, b.x); i++) { g.moveTo(i * cell, Math.max(0, a.y)); g.lineTo(i * cell, Math.min(state.map.h, b.y)); }
    for (let j = Math.max(0, Math.floor(a.y / cell)); j * cell <= Math.min(state.map.h, b.y); j++) { g.moveTo(Math.max(0, a.x), j * cell); g.lineTo(Math.min(state.map.w, b.x), j * cell); }
    g.stroke();
  }
  if (st === 'doors' && !isSams() && state.marks.checkouts.length) {
    g.fillStyle = 'rgba(31,111,235,.10)'; g.strokeStyle = '#1f6feb'; g.lineWidth = 3 / v.s;
    state.marks.checkouts.forEach(co => { g.fillRect(co[0], co[1], co[2] - co[0], co[3] - co[1]); g.strokeRect(co[0], co[1], co[2] - co[0], co[3] - co[1]); });
  }
  const boxes = gesture && gesture.box ? [gesture.box.r] : [];
  if (boxes.length) {
    g.fillStyle = 'rgba(232,37,26,.12)'; g.strokeStyle = '#e8251a'; g.lineWidth = 3 / v.s; g.setLineDash([10 / v.s, 6 / v.s]);
    for (const co of boxes) { g.fillRect(co[0], co[1], co[2] - co[0], co[3] - co[1]); g.strokeRect(co[0], co[1], co[2] - co[0], co[3] - co[1]); }
    g.setLineDash([]);
  }
  if (st === 'fill') {
    const f = state.marks.fill, [pt0, , , pl0] = f.pad;
    if (f.pad.some(Boolean)) { g.strokeStyle = 'rgba(31,111,235,.8)'; g.lineWidth = 3 / v.s; g.setLineDash([12 / v.s, 8 / v.s]); g.strokeRect(pl0, pt0, state.map.bw, state.map.bh); g.setLineDash([]); }
    if (f.cell) { g.lineWidth = 1 / v.s; g.strokeStyle = 'rgba(19,122,82,.5)'; for (const k in f.floor) { const [i, j] = k.split(',').map(Number); g.strokeRect(i * f.cell, j * f.cell, f.cell, f.cell); }
      g.strokeStyle = 'rgba(60,60,60,.6)'; for (const k in f.wall) { const [i, j] = k.split(',').map(Number); g.strokeRect(i * f.cell, j * f.cell, f.cell, f.cell); } }
    g.fillStyle = 'rgba(232,37,26,.18)'; g.strokeStyle = '#e8251a'; g.lineWidth = 3 / v.s;
    for (const e of (edgeCache && edgeCache.src === state.map.src ? edgeCache.list : [])) { const r = e.r, pad = 10; g.fillRect(r[0] - pad, r[1] - pad, r[2] - r[0] + 2 * pad, r[3] - r[1] + 2 * pad); g.strokeRect(r[0] - pad, r[1] - pad, r[2] - r[0] + 2 * pad, r[3] - r[1] + 2 * pad); }
  }
  const cuts = st === 'map' && state.build && state.build.done ? state.build.cuts || [] : [];
  if (cuts.length) {
    g.strokeStyle = '#e8251a'; g.lineWidth = 5 / v.s; g.setLineDash([16 / v.s, 9 / v.s]);
    for (const c of cuts) { const p = 40; g.strokeRect(c.r[0] - p, c.r[1] - p, c.r[2] - c.r[0] + 2 * p, c.r[3] - c.r[1] + 2 * p); }
    g.setLineDash([]);
  }
  const zsel = st === 'sections' && String(state.sel.block || '').startsWith('zone:') && zoneStrips().find(z => 'zone:' + z.code === state.sel.block);
  const zspots = zsel ? zoneSpots(zsel.code) : [];
  const blk = st === 'sections' && (state.marks.blocks.find(b => b.id === state.sel.block) || (zsel ? (zspots.length > 1 ? { r: zsel.r, shelves: Object.fromEntries(zspots.map((sp, k) => [k, sp.box])) } : { r: zsel.r }) : null));
  const br = blk && (blk.r || blockRect(blk));
  if (br) {
    g.strokeStyle = '#d29922'; g.fillStyle = 'rgba(210,153,34,.14)';
    if (blk.shelves) {
      g.lineWidth = 2 / v.s; g.setLineDash([8 / v.s, 6 / v.s]); g.strokeRect(br[0], br[1], br[2] - br[0], br[3] - br[1]); g.setLineDash([]);
      g.lineWidth = 3 / v.s;
      for (const r of Object.values(blk.shelves)) { g.fillRect(r[0], r[1], r[2] - r[0], r[3] - r[1]); g.strokeRect(r[0], r[1], r[2] - r[0], r[3] - r[1]); }
    } else {
      g.lineWidth = 4 / v.s; g.fillRect(br[0], br[1], br[2] - br[0], br[3] - br[1]); g.strokeRect(br[0], br[1], br[2] - br[0], br[3] - br[1]);
    }
  }
  if (st === 'backs' && state.sel.back) {             // the odd aisle's shelf in gold, the even one's own shelf in green
    const pr = backPairs().find(x => x.even === state.sel.back), er = pr && shelfRectOf(pr.even);
    g.lineWidth = 3 / v.s;
    if (pr) { g.strokeStyle = '#d29922'; g.fillStyle = 'rgba(210,153,34,.18)'; g.fillRect(pr.r[0], pr.r[1], pr.r[2] - pr.r[0], pr.r[3] - pr.r[1]); g.strokeRect(pr.r[0], pr.r[1], pr.r[2] - pr.r[0], pr.r[3] - pr.r[1]); }
    if (er) { g.strokeStyle = '#137a52'; g.fillStyle = 'rgba(19,122,82,.2)'; g.fillRect(er[0], er[1], er[2] - er[0], er[3] - er[1]); g.strokeRect(er[0], er[1], er[2] - er[0], er[3] - er[1]); }
  }
  const route = st === 'shop' && state.order.result;
  if (route) {                                       // the walk, under the stop numbers
    g.lineJoin = 'round'; g.lineCap = 'round';
    for (const [w, col] of [[9, 'rgba(255,255,255,.85)'], [5, '#e8251a']]) {
      g.strokeStyle = col; g.lineWidth = w / v.s;
      for (const path of route.paths) { if (path.length < 2) continue; g.beginPath(); g.moveTo(path[0][0], path[0][1]); for (let i = 1; i < path.length; i++) g.lineTo(path[i][0], path[i][1]); g.stroke(); }
    }
  }
  g.setTransform(d, 0, 0, d, 0, 0);
  const badge = (q, text, col, small) => {
    const hh = small ? 16 : 22;
    g.font = `700 ${small ? 10 : 12}px system-ui,sans-serif`; const bw = Math.max(hh, g.measureText(text).width + 12);
    g.fillStyle = col; g.beginPath(); g.roundRect ? g.roundRect(q.x - bw / 2, q.y - hh / 2, bw, hh, hh / 2) : g.rect(q.x - bw / 2, q.y - hh / 2, bw, hh); g.fill();
    g.strokeStyle = '#fff'; g.lineWidth = small ? 1.5 : 2; g.stroke();
    g.fillStyle = '#fff'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(text, q.x, q.y + 0.5);
  };
  if (st === 'doors') for (const [x, y] of state.marks.scales || []) badge(toScreen(x, y), 'Scale', '#14804a');
  if (st === 'doors' && !isSams() && state.marks.checkouts.length) { const names = checkNames(); state.marks.checkouts.forEach((co, k) => badge(toScreen((co[0] + co[2]) / 2, co[1]), names[k].replace(' self-checkout', '') + ' self-checkout', '#1f6feb')); }
  if (route) {
    if (route.startPt) { const q = toScreen(route.startPt[0], route.startPt[1]); q.y -= 28; badge(q, 'Start', '#137a52'); }
    if (route.endPt) { const q = toScreen(route.endPt[0], route.endPt[1]); q.y -= route.startPt && route.endPt[0] === route.startPt[0] && route.endPt[1] === route.startPt[1] ? 52 : 28; badge(q, 'End', '#137a52'); }   // above the door icon, or above Start
    // checked-off stops underneath, then the rest with lower numbers on top, and the next stop last and green
    const small = v.s < 0.3, isDone = k => stopDone(route.stops[k]);
    const next = route.stops.findIndex(x => !stopDone(x));
    const order = route.stops.map((x, k) => k).sort((a, b) => (isDone(b) ? 1 : 0) - (isDone(a) ? 1 : 0) || b - a);
    for (const k of order) if (k !== next) badge(toScreen(route.stops[k].x, route.stops[k].y), String(k + 1), isDone(k) ? '#8c959f' : '#101316', small);
    if (next >= 0) { const q = toScreen(route.stops[next].x, route.stops[next].y); g.fillStyle = 'rgba(232,69,30,.25)'; g.beginPath(); g.arc(q.x, q.y, 22, 0, 7); g.fill(); badge(q, String(next + 1), '#e8451e'); }
  }
  if (st === 'sections') {
    for (const b of state.marks.blocks) {
      if (!b.start || isTable(b.prefix)) continue;      // a table's old answer isn't used
      const sel = b.id === state.sel.block;
      if (!sel && !state.showDots) continue;            // the Dots button hides all but the group you're on
      const rs = b.shelves ? Object.values(b.shelves) : [blockRect(b)].filter(Boolean);
      for (const r of rs) {
        const pt = shelfEnd(r, b.start); if (!pt) continue;
        const q = toScreen(pt[0], pt[1]), k = sel ? 13 : 9, off = { left: [-k, 0], right: [k, 0], top: [0, -k], bottom: [0, k] }[b.start];
        q.x += off[0]; q.y += off[1];                    // just past the shelf's end, clear of its label
        if (!sel && v.s < 0.35) { g.fillStyle = '#d29922'; g.strokeStyle = '#fff'; g.lineWidth = 1; g.beginPath(); g.arc(q.x, q.y, 3.5, 0, 7); g.fill(); g.stroke(); }
        else badge(q, '1', sel ? '#0c0d0e' : '#d29922', !sel);
      }
    }
  }
  for (const [code, pts] of Object.entries(state.marks.lines)) {
    if (!pts.length || st === 'shop') continue;
    const col = zoneColor(code);
    g.strokeStyle = col; g.lineWidth = 3; g.beginPath();
    pts.forEach((p, i) => { const q = toScreen(p[0], p[1]); i ? g.lineTo(q.x, q.y) : g.moveTo(q.x, q.y); }); g.stroke();
    pts.forEach((p, i) => {
      const q = toScreen(p[0], p[1]);
      g.fillStyle = col; g.beginPath(); g.arc(q.x, q.y, i ? 6 : 11, 0, 7); g.fill();
      if (!i) { g.fillStyle = '#fff'; g.font = '700 12px system-ui,sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText('1', q.x, q.y + 0.5); }
    });
  }
  const unlOn = st === 'codes' && state.sel.unlOn && state.unl;
  if (unlOn) {                                       // shelves with no aisle code, boxed so they stand out even zoomed right out
    state.unl.list.forEach((c, i) => {
      const a = toScreen(c.r[0], c.r[1]), b = toScreen(c.r[2], c.r[3]), on = i === state.sel.unl, p = 5;
      const x = a.x - p, y = a.y - p, w = Math.max(10, b.x - a.x + 2 * p), h = Math.max(10, b.y - a.y + 2 * p);
      g.fillStyle = on ? 'rgba(232,37,26,.35)' : 'rgba(232,37,26,.2)'; g.fillRect(x, y, w, h);
      g.strokeStyle = '#e8251a'; g.lineWidth = on ? 4 : 2.5; g.strokeRect(x, y, w, h);
    });
  }
  if (state.showDots && !unlOn && (st === 'codes' || st === 'map')) {
    for (const r of state.marks.codes) {
      const q = toScreen(r.x, r.y);
      if (q.x < -10 || q.y < -10 || q.x > cv.width / d + 10 || q.y > cv.height / d + 10) continue;
      const col = r.st === 'u' ? '#1f6feb' : r.st === 'p' ? '#d29922' : '#e8251a';
      g.fillStyle = col; g.strokeStyle = '#fff'; g.lineWidth = 1.5;
      g.beginPath(); g.arc(q.x, q.y, v.s > 0.5 ? 5 : 3.5, 0, 7); g.fill(); g.stroke();
    }
  }
  const sc = state.sel.code && codeOf(state.sel.code);
  if (sc && st === 'codes') {
    const q = toScreen(sc.x, sc.y);
    g.strokeStyle = '#e8251a'; g.lineWidth = 3; g.beginPath(); g.arc(q.x, q.y, 16, 0, 7); g.stroke();
    g.font = '700 14px system-ui,sans-serif'; const w = g.measureText(sc.c).width + 14;
    g.fillStyle = '#0c0d0e'; g.fillRect(q.x + 18, q.y - 26, w, 24); g.fillStyle = '#fff'; g.textAlign = 'left'; g.textBaseline = 'middle'; g.fillText(sc.c, q.x + 25, q.y - 14);
  }
  for (const [x, y] of state.marks.doors) {
    const q = toScreen(x, y);
    g.fillStyle = '#e8251a'; g.beginPath(); g.arc(q.x, q.y, 15, 0, 7); g.fill();
    g.strokeStyle = '#fff'; g.lineWidth = 2.5; g.beginPath();
    g.moveTo(q.x - 4, q.y - 7); g.lineTo(q.x - 4, q.y + 7); g.moveTo(q.x - 7, q.y + 3); g.lineTo(q.x - 4, q.y + 7); g.lineTo(q.x - 1, q.y + 3);
    g.moveTo(q.x + 4, q.y + 7); g.lineTo(q.x + 4, q.y - 7); g.moveTo(q.x + 1, q.y - 3); g.lineTo(q.x + 4, q.y - 7); g.lineTo(q.x + 7, q.y - 3); g.stroke();
  }
}
const codeOf = c => state.marks.codes.find(r => r.c === c);
// ---------- filling in what the screenshots missed ----------
// Room added on any side (pad: top, right, bottom, left, in map pixels), floor and walls painted on a fine grid, and
// the open edges the driver said are as far as Spark goes. The map picture stays as it was built; this is drawn over it.
function blankFill() { return { pad: [0, 0, 0, 0], cell: 0, color: null, floor: {}, wall: {}, ok: '' }; }
function setMap(m) { if (state.map && state.map.url && (!m || m.url !== state.map.url)) URL.revokeObjectURL(state.map.url); if (m) { m.base = m.src; m.bw = m.w; m.bh = m.h; } state.map = m; mapPix = null; walkGrid = null; state.order = blankOrder(); }
// The map as shown and walked: the picture, with any added room around it and the painted floor and walls on top
function composeMap() {
  const mp = state.map; if (!mp) return;
  const f = state.marks.fill || blankFill(), base = mp.base || mp.src, bw = mp.bw || mp.w, bh = mp.bh || mp.h, [pt, pr, pb, pl] = f.pad;
  const painted = Object.keys(f.floor).length + Object.keys(f.wall).length;
  let c = base, w = bw, h = bh;
  if (pt || pr || pb || pl || painted) {
    c = canvasOf(bw + pl + pr, bh + pt + pb); w = c.width; h = c.height;
    const g = c.getContext('2d'); g.fillStyle = '#ffffff'; g.fillRect(0, 0, w, h); g.drawImage(base, pl, pt);
    const cz = f.cell, sq = (o, col) => { g.fillStyle = col; for (const k in o) { const [i, j] = k.split(',').map(Number); g.fillRect(i * cz, j * cz, cz, cz); } };
    if (painted) { sq(f.floor, `rgb(${(f.color || [240, 240, 240]).join(',')})`); sq(f.wall, '#c4c4c4'); }
  }
  if (mp.src !== c || mp.w !== w || mp.h !== h) { mp.src = c; mp.w = w; mp.h = h; mapPix = null; walkGrid = null; state.unl = null; }
}
// the floor colour to paint with: Sam's Club's light blue, or the commonest floor grey of this map
function floorColor() {
  if (isSams()) return [228, 244, 252];
  isShelf(0, 0);
  const { d } = mapPix, n = {}; let best = null;
  for (let p = 0; p < d.length; p += 4 * 97) { const v = (d[p] + d[p + 1] + d[p + 2]) / 3; if (v < 236 || v >= 252) continue; const k = (d[p] >> 2) + ',' + (d[p + 1] >> 2) + ',' + (d[p + 2] >> 2); n[k] = (n[k] || 0) + 1; if (!best || n[k] > n[best]) best = k; }
  return best ? best.split(',').map(v => v * 4 + 2) : [244, 244, 244];
}
// Move everything on the map by dx, dy (room added on the top or left side): labels, shelves, doors, saved spots,
// painted areas and lines, and this order's best guesses. dx and dy are whole display squares.
function shiftAll(dx, dy) {
  const m = state.marks, P = p => p && [p[0] + dx, p[1] + dy], Rr = r => r && [r[0] + dx, r[1] + dy, r[2] + dx, r[3] + dy];
  for (const c of m.codes) { c.x += dx; c.y += dy; }
  m.doors = m.doors.map(P); m.scales = (m.scales || []).map(P); m.checkouts = (m.checkouts || []).map(Rr); m.pickup = m.pickup ? P(m.pickup) : null;
  m.fixes = Object.fromEntries(Object.entries(m.fixes || {}).map(([k, p]) => [k, P(p)]));
  for (const b of m.blocks) if (b.shelves) b.shelves = Object.fromEntries(Object.entries(b.shelves).map(([k, r]) => [k, Rr(r)]));
  m.shelfFix = Object.fromEntries(Object.entries(m.shelfFix || {}).map(([k, r]) => [k, Rr(r)]));
  const zc = m.zones.cell, zi = dx / zc, zj = dy / zc;
  for (const k of Object.keys(m.zones.cells)) m.zones.cells[k] = new Set([...m.zones.cells[k]].map(key => { const [i, j] = key.split(',').map(Number); return (i + zi) + ',' + (j + zj); }));
  m.lines = Object.fromEntries(Object.entries(m.lines || {}).map(([k, ps]) => [k, ps.map(P)]));
  m.notAisles = (m.notAisles || []).map(k => Rr(k.split(',').map(Number)).join(','));
  const f = m.fill, fc = f.cell;
  if (fc) for (const o of ['floor', 'wall']) f[o] = Object.fromEntries(Object.keys(f[o]).map(key => { const [i, j] = key.split(',').map(Number); return [(i + dx / fc) + ',' + (j + dy / fc), 1]; }));
  for (const it of state.order.items || []) if (it.guess) it.guess = P(it.guess);
  state.order.result = null;
  state.view.tx -= dx * state.view.s; state.view.ty -= dy * state.view.s;
}
// painting the fill layer: floor, wall or erase, on squares a third of a display square
function fillAt(pt) {
  const m = state.marks, f = m.fill;
  if (!state.map || pt.x < 0 || pt.y < 0 || pt.x >= state.map.w || pt.y >= state.map.h) return;
  if (!f.cell) f.cell = m.zones.cell / 3;
  const key = Math.floor(pt.x / f.cell) + ',' + Math.floor(pt.y / f.cell), b = state.sel.brush || 'floor';
  if (b === 'floor') { if (!f.color) f.color = floorColor(); f.floor[key] = 1; delete f.wall[key]; }
  else if (b === 'wall') { f.wall[key] = 1; delete f.floor[key]; }
  else { delete f.floor[key]; delete f.wall[key]; }
}
// About 30 feet of room on one side, in whole display squares and whole walking-grid squares (5 px), so the map you
// built still lines up with both grids exactly as it did
function addRoom(side) {
  const m = state.marks, f = m.fill, zc = m.zones.cell, gcd = (a, b) => b ? gcd(b, a % b) : a, unit = zc * 5 / gcd(zc, 5);
  const step = unit * Math.max(1, Math.round(30 * (pxPerFoot() || 4) / unit));
  pushUndo();
  if (!f.cell) f.cell = zc / 3;
  const k = { top: 0, right: 1, bottom: 2, left: 3 }[side];
  f.pad[k] += step;
  if (side === 'top') shiftAll(0, step); else if (side === 'left') shiftAll(step, 0);
  composeMap(); afterChange();
}
// Where the store's floor runs off the screenshots, or into a blank stretch they didn't cover, instead of meeting a
// wall: the open edges, longest first, each with where it is and about how long
let edgeCache = null;
function openEdges() {
  if (!state.map) return [];
  if (edgeCache && edgeCache.src === state.map.src) return edgeCache.list;
  const list = findOpenEdges(); edgeCache = { src: state.map.src, list }; return list;
}
function findOpenEdges() {
  const G = getWalkGrid(), { gw, gh, ok, outside, blocked, C } = G, N = gw * gh, open = new Uint8Array(N), R = 4;
  for (let i = 0; i < N; i++) {
    if (!ok[i]) continue;
    const x = i % gw, y = (i / gw) | 0;
    for (const [ddx, ddy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      for (let k = 1; k <= R; k++) {
        const xx = x + ddx * k, yy = y + ddy * k;
        if (xx < 0 || yy < 0 || xx >= gw || yy >= gh) { open[i] = 1; break; }
        const j = yy * gw + xx;
        if (outside[j]) { open[i] = 1; break; }
        if (blocked[j]) break;                       // a wall or shelf: closed
      }
      if (open[i]) break;
    }
  }
  const seen = new Uint8Array(N), ft = pxPerFoot() || 4, out = [];
  for (let s0 = 0; s0 < N; s0++) {
    if (!open[s0] || seen[s0]) continue;
    const st = [s0]; seen[s0] = 1; let x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1;
    while (st.length) {
      const i = st.pop(), x = i % gw, y = (i / gw) | 0;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      for (let ddy = -4; ddy <= 4; ddy++) for (let ddx = -4; ddx <= 4; ddx++) { const xx = x + ddx, yy = y + ddy; if (xx < 0 || yy < 0 || xx >= gw || yy >= gh) continue; const j = yy * gw + xx; if (open[j] && !seen[j]) { seen[j] = 1; st.push(j); } }
    }
    const r = [x0 * C, y0 * C, (x1 + 1) * C, (y1 + 1) * C], len = Math.max(r[2] - r[0], r[3] - r[1]) / ft;
    if (len < 40) continue;                           // an entrance, not a missing stretch
    const W = state.map.w, H = state.map.h, cx = (r[0] + r[2]) / 2, cy = (r[1] + r[3]) / 2, edge = 0.06;
    const wide = r[2] - r[0] >= r[3] - r[1];
    const where = wide && r[1] < H * edge ? 'along the top' : wide && r[3] > H * (1 - edge) ? 'along the bottom' : !wide && r[0] < W * edge ? 'along the left side' : !wide && r[2] > W * (1 - edge) ? 'along the right side'
      : `a blank stretch, ${cy < H / 3 ? 'upper' : cy > 2 * H / 3 ? 'lower' : 'middle'} ${cx < W / 3 ? 'left' : cx > 2 * W / 3 ? 'right' : 'middle'}`.replace('middle middle', 'middle');
    out.push({ r, ft: Math.round(len / 10) * 10, where, key: r.map(v => Math.round(v / 50)).join(',') });
  }
  return out.sort((a, b) => b.ft - a.ft);
}
const edgesKey = es => es.map(e => e.key).join('|');

// Labels sit at one end of their shelves; look at the map's shelf grey to see which way the shelves run
let mapPix = null;
function isShelf(x, y) {
  if (!mapPix) {
    const c = canvasOf(state.map.w, state.map.h), g = c.getContext('2d');
    g.drawImage(state.map.src, 0, 0);
    mapPix = { d: g.getImageData(0, 0, c.width, c.height).data, w: c.width, h: c.height };
    try { cleanSeams(mapPix.d, c.width, c.height); } catch (e) { /* plan on the map as drawn */ }   // maps built before seams were painted out
  }
  x = Math.round(x); y = Math.round(y);
  if (x < 0 || y < 0 || x >= mapPix.w || y >= mapPix.h) return false;
  const i = (y * mapPix.w + x) * 4, r = mapPix.d[i], gg = mapPix.d[i + 1], b = mapPix.d[i + 2], v = (r + gg + b) / 3;
  return v >= 205 && v <= 236 && Math.max(r, gg, b) - Math.min(r, gg, b) < 12;
}
// A display painted as separate spots: groups of squares that touch (corners too). One strip is one spot.
function zoneSpots(code) {
  const set = state.marks.zones.cells[code], cz = state.marks.zones.cell, left = new Set(set || []), out = [];
  for (const k0 of [...left]) {
    if (!left.has(k0)) continue;
    const cells = [], todo = [k0]; left.delete(k0);
    while (todo.length) { const k = todo.pop(), [i, j] = k.split(',').map(Number); cells.push([i, j]);
      for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) { const n = (i + di) + ',' + (j + dj); if (left.has(n)) { left.delete(n); todo.push(n); } } }
    const is = cells.map(c => c[0]), js = cells.map(c => c[1]);
    out.push({ cells, box: [Math.min(...is) * cz, Math.min(...js) * cz, (Math.max(...is) + 1) * cz, (Math.max(...js) + 1) * cz], cx: (Math.min(...is) + Math.max(...is) + 1) * cz / 2, cy: (Math.min(...js) + Math.max(...js) + 1) * cz / 2 });
  }
  return out;
}
// The way section numbers run through a display's paint, from the section 1 end: a strip from end to end, or separate
// spots one after another (along the Dairy coolers, round the corner and down the meat wall), each spot along its own
// length. Only painted squares count, so the gaps between spots hold no sections.
function zonePath(code, start, H) {
  const cz = state.marks.zones.cell, spots = zoneSpots(code);
  if (!spots.length) return null;
  const seg = (sp, h, fromLow) => {             // one spot: along its length, from one end
    const ax = h ? 0 : 1, idx = [...new Set(sp.cells.map(c => c[ax]))].sort((x, y) => x - y), lo = idx[0] * cz, hi = (idx[idx.length - 1] + 1) * cz;
    const cross = sp.cells.reduce((a, c) => a + (c[1 - ax] + 0.5) * cz, 0) / sp.cells.length;
    const a = fromLow ? lo : hi, b = fromLow ? hi : lo, pt = u => h ? [u, cross] : [cross, u];
    return { h, a, b, len: idx.length * cz, box: sp.box, from: pt(a), to: pt(b), cells: sp.cells.map(c => [(c[0] + 0.5) * cz, (c[1] + 0.5) * cz]) };
  };
  const rev = start === 'right' || start === 'bottom';
  if (spots.length === 1) { const p = [seg(spots[0], H, !rev)]; return { segs: p, len: p[0].len }; }
  // the first spot: the one furthest toward the section 1 end, and of a tie (a row of coolers along a wall) the one
  // furthest from the spot at the other end
  const key = sp => H ? sp.cx : sp.cy, sign = rev ? -1 : 1;
  const best = Math.min(...spots.map(sp => sign * key(sp))), far = spots.reduce((b, sp) => sign * key(sp) > sign * key(b) ? sp : b);
  const dist = (p, q) => Math.hypot(p.cx - q.cx, p.cy - q.cy);
  let cur = spots.filter(sp => sign * key(sp) <= best + cz).reduce((b, sp) => dist(sp, far) > dist(b, far) ? sp : b);
  const order = [cur], left = new Set(spots); left.delete(cur);
  while (left.size) { let nb = null; for (const sp of left) if (!nb || dist(cur, sp) < dist(cur, nb)) nb = sp; order.push(nb); left.delete(nb); cur = nb; }
  const segs = order.map((sp, k) => {
    const w = sp.box[2] - sp.box[0], h0 = sp.box[3] - sp.box[1], h = w === h0 ? H : w > h0;
    const ref = order[k + 1] || order[k - 1], toward = h ? (ref.cx - sp.cx) : (ref.cy - sp.cy);
    const fromLow = order[k + 1] ? toward > 0 : toward < 0;   // run toward the next spot (the last one away from the one before)
    return seg(sp, h, fromLow);
  });
  return { segs, len: segs.reduce((a, s0) => a + s0.len, 0) };
}
// a distance along that path, from the section 1 end, as a point on a painted square
function pathAt(path, t) {
  let k = 0;
  while (k < path.segs.length - 1 && t > path.segs[k].len) { t -= path.segs[k].len; k++; }
  const sg = path.segs[k], u = sg.a + Math.sign(sg.b - sg.a || 1) * Math.min(t, sg.len), cz = state.marks.zones.cell;
  const along = c => sg.h ? c[0] : c[1], near = sg.cells.filter(c => Math.abs(along(c) - u) <= cz * 0.75), use = near.length ? near : sg.cells;
  const cross = use.reduce((a, c) => a + (sg.h ? c[1] : c[0]), 0) / use.length;
  return sg.h ? [u, cross] : [cross, u];
}
const shelfEnd = (r, st) => ({ left: [r[0], (r[1] + r[3]) / 2], right: [r[2], (r[1] + r[3]) / 2], top: [(r[0] + r[2]) / 2, r[1]], bottom: [(r[0] + r[2]) / 2, r[3]] })[st];
function blockRect(b) {
  if (!state.map) return null;
  const rs = b.shelves ? Object.values(b.shelves) : [];
  if (rs.length) {
    const pad = 24;
    return [Math.max(0, Math.min(...rs.map(r => r[0])) - pad), Math.max(0, Math.min(...rs.map(r => r[1])) - pad),
      Math.min(state.map.w, Math.max(...rs.map(r => r[2])) + pad), Math.min(state.map.h, Math.max(...rs.map(r => r[3])) + pad)];
  }
  const ps = b.codes.map(codeOf).filter(Boolean);
  if (!ps.length) return null;
  if (b.side === undefined) {
    let neg = 0, posi = 0;
    try {
      for (const p of ps) for (let t = 30; t <= 150; t += 10) {
        const [ax, ay] = b.axis === 'col' ? [t, 0] : [0, t];
        if (isShelf(p.x - ax, p.y - ay)) neg++;
        if (isShelf(p.x + ax, p.y + ay)) posi++;
      }
    } catch (e) { /* unreadable pixels: show both sides */ }
    b.side = neg === posi ? 0 : neg > posi ? -1 : 1;
  }
  const xs = ps.map(p => p.x), ys = ps.map(p => p.y), pad = 40, reach = b.axis === 'col' ? 420 : 300;
  const r = [Math.min(...xs) - pad, Math.min(...ys) - pad, Math.max(...xs) + pad, Math.max(...ys) + pad];
  const lo = b.axis === 'col' ? 0 : 1, hi = lo + 2;
  if (b.side <= 0) r[lo] -= reach;
  if (b.side >= 0) r[hi] += reach;
  r[0] = Math.max(0, r[0]); r[1] = Math.max(0, r[1]); r[2] = Math.min(state.map.w, r[2]); r[3] = Math.min(state.map.h, r[3]);
  return r;
}

// gestures: one finger pans (or paints / draws in those modes), two fingers pinch, a short tap acts
const pts = new Map();
let gesture = null;
const local = e => { const r = cv.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
cv.addEventListener('pointerdown', e => {
  if (!state.map) return;
  cv.setPointerCapture(e.pointerId);
  const p = local(e); pts.set(e.pointerId, p);
  if (pts.size === 1) {
    gesture = { type: 'one', sx: p.x, sy: p.y, lx: p.x, ly: p.y, t: performance.now(), moved: false };
    if (state.mode === 'paint' || state.mode === 'erase') { pushUndo(); gesture.paint = true; paintAt(toMap(p.x, p.y)); }
    if (state.mode === 'fill') { pushUndo(); gesture.fill = true; fillAt(toMap(p.x, p.y)); }
    if (state.mode === 'shelfbox' || state.mode === 'checkbox') { pushUndo(); const m = toMap(p.x, p.y); gesture.box = { a: m, r: [m.x, m.y, m.x, m.y] }; }
  } else if (pts.size === 2) {
    const [a, b] = [...pts.values()];
    if (gesture && gesture.box) gesture.box = null;
    gesture = { type: 'two', d: Math.hypot(a.x - b.x, a.y - b.y), mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2, moved: true };
  }
});
cv.addEventListener('pointermove', e => {
  if (!pts.has(e.pointerId) || !gesture) return;
  const p = local(e); pts.set(e.pointerId, p);
  if (gesture.type === 'two' && pts.size >= 2) {
    const [a, b] = [...pts.values()], d = Math.hypot(a.x - b.x, a.y - b.y), mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
    if (gesture.d > 0) zoomAt(d / gesture.d, mx, my);
    state.view.tx += mx - gesture.mx; state.view.ty += my - gesture.my;
    gesture.d = d; gesture.mx = mx; gesture.my = my; draw(); return;
  }
  if (gesture.type !== 'one') return;
  if (Math.hypot(p.x - gesture.sx, p.y - gesture.sy) > 7) gesture.moved = true;
  if (gesture.paint || gesture.fill) {
    const a = toMap(gesture.lx, gesture.ly), b = toMap(p.x, p.y), cell = gesture.fill ? state.marks.fill.cell : state.marks.zones.cell, put = gesture.fill ? fillAt : paintAt;
    const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / (cell / 2)));
    for (let i = 1; i <= n; i++) put({ x: a.x + (b.x - a.x) * i / n, y: a.y + (b.y - a.y) * i / n });
  } else if (gesture.box) {
    const m = toMap(p.x, p.y); gesture.box.r = [Math.min(gesture.box.a.x, m.x), Math.min(gesture.box.a.y, m.y), Math.max(gesture.box.a.x, m.x), Math.max(gesture.box.a.y, m.y)];
  } else if (gesture.moved) {
    state.view.tx += p.x - gesture.lx; state.view.ty += p.y - gesture.ly; state.view.auto = false;
  }
  gesture.lx = p.x; gesture.ly = p.y; draw();
});
const endPointer = e => {
  if (!pts.has(e.pointerId)) return;
  const p = local(e); pts.delete(e.pointerId);
  if (gesture && gesture.type === 'one') {
    if (gesture.box) {
      const r = gesture.box.r;
      if (r[2] - r[0] > 8 && r[3] - r[1] > 8) {
        if (state.mode === 'shelfbox') {
          const c = state.sel.fixCode, m = state.marks, quick = !!(state.sel.quick && state.sel.quick.code === c), backs = state.step === 'backs' || quick;
          m.shelfFix = { ...(m.shelfFix || {}), [c]: r.map(v => Math.round(v)) };
          if (m.turn) delete m.turn[c];
          if (backs) {                               // an even aisle of its own: its label goes at one end of what you drew
            const H = r[2] - r[0] >= r[3] - r[1];
            if (!codeOf(c)) m.codes.push({ c, x: Math.round(H ? r[0] + 4 : (r[0] + r[2]) / 2), y: Math.round(H ? (r[1] + r[3]) / 2 : r[1] + 4), st: 'u' });
            m.review = m.review.filter(x => x !== c);
            if (num(c) % 2 === 0) m.backs = { ...(m.backs || {}), [c]: 'own' };
          }
          regroup();
          const nb = m.blocks.find(b => b.codes.includes(c)); state.sel.block = nb ? nb.id : null;
          gesture.box = null; setMode('pan'); afterChange();
          if (quick) askEnd(nb, c, () => { state.sel.quick = null; const o = state.order; if (o.result) o.stale = true; scheduleSave(); flash(`${c} is on the map now`); renderAll(); });
          else if (backs) askEnd(nb, c, () => { state.sel.back = nextBack(c); state.sel.shownBack = null; renderPanel(); draw(); });
        } else if (state.mode === 'checkbox') {
          const m = state.marks; m.checkouts.push(r.map(v => Math.round(v))); m.checkHours = [...m.checkouts.slice(0, -1).map((_, k) => (m.checkHours || [])[k] || { always: true }), { always: true }];
          gesture.box = null; setMode('pan'); afterChange();
        }
      }
      else state.undo.pop();
    } else if (gesture.paint) afterChange();
    else if (gesture.fill) { composeMap(); afterChange(); }
    else if (!gesture.moved && performance.now() - gesture.t < 700) tap(toMap(p.x, p.y), p);
  }
  if (pts.size === 1) { const q = [...pts.values()][0]; gesture = { type: 'one', sx: q.x, sy: q.y, lx: q.x, ly: q.y, t: 0, moved: true }; }
  else if (pts.size === 0) gesture = null;
  draw();
};
cv.addEventListener('pointerup', endPointer);
cv.addEventListener('pointercancel', endPointer);
cv.addEventListener('wheel', e => { if (!state.map) return; e.preventDefault(); const p = local(e); zoomAt(Math.exp(-e.deltaY * 0.0015), p.x, p.y); }, { passive: false });
$('#zIn').onclick = () => { const r = viewer.getBoundingClientRect(); zoomAt(1.4, r.width / 2, r.height / 2); };
$('#zOut').onclick = () => { const r = viewer.getBoundingClientRect(); zoomAt(1 / 1.4, r.width / 2, r.height / 2); };
$('#zFit').onclick = fit;
$('#dotsBtn').onclick = () => { state.showDots = !state.showDots; $('#dotsBtn').setAttribute('aria-pressed', String(state.showDots)); draw(); };
$('#undoBtn').onclick = () => {
  const snap = state.undo.pop();
  if (!snap) { flash('Nothing to undo'); return; }
  state.marks = unpack(snap); composeMap(); afterChange(true);
};

// ---------- marking actions ----------
function pack(m) { return JSON.stringify({ ...m, zones: { cell: m.zones.cell, cells: Object.fromEntries(Object.entries(m.zones.cells).map(([k, s]) => [k, [...s]])) } }); }
function unpack(s) {
  const m = typeof s === 'string' ? JSON.parse(s) : s, z = m.zones || { cell: 36, cells: {} };
  const out = { ...blankMarks(), ...m, zones: { cell: z.cell || 36, cells: Object.fromEntries(Object.entries(z.cells || {}).map(([k, a]) => [k, new Set(a)])) } };
  if (!Array.isArray(out.checkouts)) out.checkouts = [];
  if (out.checkout) out.checkouts = [...out.checkouts, out.checkout];   // older files had one box
  delete out.checkout;
  return out;
}
function pushUndo() { state.undo.push(pack(state.marks)); if (state.undo.length > 80) state.undo.shift(); }
function afterChange(fromUndo) { if (state.tab !== 'shop') state.order.result = null; draw(); renderPanel(); renderHint(); scheduleSave(); if (!fromUndo) $('#undoBtn').disabled = false; }
function paintAt(m) {
  const z = state.marks.zones, cell = z.cell;
  if (m.x < 0 || m.y < 0 || m.x > state.map.w || m.y > state.map.h) return;
  const key = Math.floor(m.x / cell) + ',' + Math.floor(m.y / cell);
  if (state.mode === 'erase') { for (const s of Object.values(z.cells)) s.delete(key); }
  else { for (const [k, s] of Object.entries(z.cells)) if (k !== state.sel.zone) s.delete(key); (z.cells[state.sel.zone] = z.cells[state.sel.zone] || new Set()).add(key); }
}
function tap(m, screen) {
  const near = (x, y, r) => { const q = toScreen(x, y); return Math.hypot(q.x - screen.x, q.y - screen.y) <= r; };
  if (state.mode === 'place' && state.sel.place) {
    pushUndo();
    const c = state.sel.place, ex = codeOf(c);
    if (ex) { ex.x = Math.round(m.x); ex.y = Math.round(m.y); ex.st = 'u'; }
    else state.marks.codes.push({ c, x: Math.round(m.x), y: Math.round(m.y), st: 'u' });
    state.marks.review = state.marks.review.filter(x => x !== c);
    state.sel.code = c;
    const next = state.sel.queue ? state.marks.review[0] : null;
    if (next) state.sel.place = next; else { state.sel.place = null; state.mode = 'pan'; }
    afterChange(); return;
  }
  if (state.mode === 'fix') { foundHere(m); return; }
  if (state.mode === 'here') {                 // replan the rest of the route from this spot
    state.mode = 'pan'; cv.style.cursor = 'grab'; renderHint();
    if (state.order.result) { logEvent('here', { at: [Math.round(m.x), Math.round(m.y)] }); findRoute({ from: { x: m.x, y: m.y } }); }
    return;
  }
  if (state.mode === 'scale') {
    pushUndo(); state.marks.scales = state.marks.scales || [];
    const i = state.marks.scales.findIndex(([x, y]) => near(x, y, 22));
    if (i >= 0) state.marks.scales.splice(i, 1); else state.marks.scales.push([Math.round(m.x), Math.round(m.y)]);
    afterChange(); return;
  }
  if (state.mode === 'door') {
    pushUndo();
    const i = state.marks.doors.findIndex(([x, y]) => near(x, y, 22));
    if (i >= 0) state.marks.doors.splice(i, 1); else state.marks.doors.push([Math.round(m.x), Math.round(m.y)]);
    afterChange(); return;
  }
  if (state.mode === 'line') {
    pushUndo();
    (state.marks.lines[state.sel.zone] = state.marks.lines[state.sel.zone] || []).push([Math.round(m.x), Math.round(m.y)]);
    afterChange(); return;
  }
  if (state.tab === 'shop' && state.order.result) {          // tap a stop number to see it in the list
    const rs = state.order.result.stops; let best = -1, bd = 24;
    rs.forEach((x, k) => { const q = toScreen(x.x, x.y), dd = Math.hypot(q.x - screen.x, q.y - screen.y); if (dd < bd) { bd = dd; best = k; } });
    if (best >= 0) { state.order.open = stopKey(rs[best]); renderPanel(); const li = document.querySelector(`[data-stop="${best}"]`); if (li) li.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }
    return;
  }
  if (state.tab === 'maps' && state.step === 'codes' && state.sel.unlOn && state.unl) {
    const pad = 14 / state.view.s, i = state.unl.list.findIndex(c => m.x >= c.r[0] - pad && m.x <= c.r[2] + pad && m.y >= c.r[1] - pad && m.y <= c.r[3] + pad);
    if (i >= 0) { state.sel.unl = i; state.sel.code = null; renderPanel(); draw(); return; }
  }
  if (state.tab === 'maps' && (state.step === 'codes' || state.step === 'map')) {
    let best = null, bd = 18;
    for (const r of state.marks.codes) { const q = toScreen(r.x, r.y), dd = Math.hypot(q.x - screen.x, q.y - screen.y); if (dd < bd) { bd = dd; best = r; } }
    state.sel.code = best ? best.c : null;
    if (best && state.step === 'map') go('codes'); else { renderPanel(); draw(); }
  }
}
// ---------- tabs, views, steps ----------
const panel = $('#panel'), page = $('#page');
function viewKind() {
  if (state.tab === 'help') return 'page';
  if (state.tab === 'maps') return state.editing ? 'edit' : 'page';
  return state.map ? 'work' : 'page';
}
function renderAll() {
  const k = viewKind(), b = document.body, wasHidden = !b.classList.contains('view-work') && !b.classList.contains('view-edit');
  for (const c of [...b.classList]) if (/^(tab|view)-/.test(c)) b.classList.remove(c);
  b.classList.add('tab-' + state.tab, 'view-' + k);
  b.classList.toggle('shopping', state.tab === 'shop' && !!state.map && !!state.order.result);
  for (const t of document.querySelectorAll('#tabs button')) t.setAttribute('aria-current', t.dataset.tab === state.tab ? 'page' : 'false');
  renderSteps();
  if (k === 'page') renderPage(); else renderPanel();
  renderHint(); setSaveState(); renderNextbar(); keepAwake();
  if (k !== 'page' && wasHidden && state.map && state.view.auto) requestAnimationFrame(fit); else draw();
}
function renderPage() {
  const f = { shop: pageShop, maps: pageMaps, help: pageHelp }[state.tab];
  page.replaceChildren(...f().filter(Boolean));
}
function setTab(t, opts = {}) {
  if (!['shop', 'maps', 'help'].includes(t)) t = 'shop';
  if (state.mode !== 'pan') { state.mode = 'pan'; cv.style.cursor = 'grab'; }
  state.tab = t;
  if (location.hash !== '#' + t && !(opts.keepHash && location.hash.startsWith('#' + t))) { try { history.replaceState(null, '', '#' + t); } catch (e) { /* file:// pages */ } }
  renderAll();
  if (!opts.keepScroll) $('#main').scrollTop = 0;
}
$('#tabs').addEventListener('click', e => { const b = e.target.closest('button'); if (b) setTab(b.dataset.tab); });
addEventListener('hashchange', () => { const t = location.hash.slice(1).split('-')[0]; if (t && t !== state.tab) setTab(t, { keepHash: true }); });
$('#backToMaps').addEventListener('click', () => { flushSave(); state.editing = false; setTab('maps'); });
function revealViewer() {
  if (!window.matchMedia('(max-width:900px)').matches) return;
  const r = viewer.getBoundingClientRect();
  if (r.top < -40 || r.bottom > innerHeight + 40) viewer.scrollIntoView({ block: 'start', behavior: 'smooth' });
}
function setMode(mode, extra = {}) {
  state.mode = mode; Object.assign(state.sel, extra);
  if (mode !== 'pan') revealViewer();
  cv.style.cursor = mode === 'pan' ? 'grab' : 'crosshair';
  renderHint(); renderPanel(); draw();
}
function renderHint() {
  const h = $('#hint'); h.replaceChildren();
  let msg = '';
  if (state.mode === 'place' && state.sel.place) msg = isSams() && !SAMS_RE.test(state.sel.place) ? `Tap where aisle ${state.sel.place} is` : `Tap where ${state.sel.place}'s label is`;
  else if (state.mode === 'door') msg = 'Tap each entrance. Tap a door again to remove it.';
  else if (state.mode === 'checkbox') msg = 'Drag a box over one self-checkout area';
  else if (state.mode === 'scale') msg = 'Tap each produce scale. Tap one again to remove it.';
  else if (state.mode === 'fix') msg = state.sel.fixKind === 'aisle' && isSams() ? `Tap where aisle ${state.sel.addCode} is on the map. Its items go there.` : state.sel.fixKind === 'aisle' ? `Tap where ${state.sel.addCode}'s label would be, at the end of its shelf${state.sel.addFor !== state.sel.addCode ? ` (${state.sel.addFor} is its back)` : ''}` : 'Tap the spot on the map where you found it';
  else if (state.mode === 'here') msg = 'Tap where you are now. The rest of the route is planned from there.';
  else if (state.mode === 'shelfbox') msg = `Drag a box over the whole shelf for ${state.sel.fixCode}`;
  else if (state.mode === 'paint') msg = `Painting ${state.sel.zone}: drag over the map. Two fingers move it.`;
  else if (state.mode === 'erase') msg = 'Erasing: drag over painted squares';
  else if (state.mode === 'fill') msg = { floor: 'Painting floor: drag over the map. Two fingers move it.', wall: 'Painting walls: drag along where the store ends.', erase: 'Erasing: drag over painted floor and walls' }[state.sel.brush || 'floor'];
  else if (state.mode === 'line') msg = `Tap ${state.sel.zone} displays in number order, starting with 1`;
  if (!msg) { h.classList.remove('on'); return; }
  h.append(el('span', { text: msg, style: 'flex:1' }));
  if (state.mode === 'place' && state.sel.queue) h.append(el('button', { text: 'Skip', on: { click: () => { const r = state.marks.review, i = r.indexOf(state.sel.place); const next = r[(i + 1) % r.length]; state.sel.place = next === state.sel.place ? null : next; if (!state.sel.place) setMode('pan'); else renderHint(); } } }));
  h.append(el('button', { text: state.mode === 'fix' || state.mode === 'here' ? 'Cancel' : 'Done', on: { click: () => setMode('pan', { place: null, queue: false }) } }));
  h.classList.add('on');
}
function go(step) {
  if (!stepList().some(s => s[0] === step)) step = 'save';
  state.step = step; state.editing = true;
  if (state.mode !== 'pan') setMode('pan', { place: null, queue: false });
  if (state.tab !== 'maps') { state.tab = 'maps'; try { history.replaceState(null, '', '#maps'); } catch (e) { /* no matter */ } }
  renderAll();
  if (state.map && step !== 'sections' && step !== 'backs') requestAnimationFrame(fit);
  if (step === 'backs') state.sel.shownBack = null;          // show the one it's on
  if (step === 'doors' && state.map) setMode('door');
}
// A setup step is done when nothing in it is left to answer
function stepDone(step) {
  const m = state.marks;
  if (!state.map) return false;
  try {
    switch (step) {
      case 'map': return true;
      case 'fill': { if (!(edgeCache && edgeCache.src === state.map.src)) { setTimeout(() => { if (state.map) { openEdges(); renderSteps(); } }, 50); return false; }
        const es = edgeCache.list; return !es.length || state.marks.fill.ok === edgesKey(es); }
      case 'codes': return !m.review.length && !unlList().length;
      case 'backs': { const bp = backPairs().filter(x => x.ask); return bp.every(x => x.ans && (x.ans !== 'own' || shelfRectOf(x.even))); }
      case 'doors': return m.doors.length > 0;
      case 'displays': return Object.values(m.zones.cells).some(z => z && z.size);
      case 'sections': { const runs = sectionRuns(); return runs.every(b => b.start); }
      default: return false;
    }
  } catch (e) { return false; }
}
function renderSteps() {
  const steps = stepList().map(s => s[0]), marks = state.tab === 'maps' && state.editing;
  for (const b of document.querySelectorAll('#steps button')) {
    b.setAttribute('aria-current', b.dataset.step === state.step ? 'step' : 'false');
    b.disabled = b.dataset.step !== 'map' && b.dataset.step !== 'save' && !state.map;
    b.hidden = !steps.includes(b.dataset.step);
    const n = b.querySelector('.n'), done = marks && !b.hidden && stepDone(b.dataset.step);
    b.classList.toggle('done', done);
    if (n) n.textContent = done ? '✓' : String(steps.indexOf(b.dataset.step) + 1);
  }
  $('#storeName').textContent = state.tab === 'help' ? '' : state.store.name || (state.map ? 'Unnamed store' : '');
  document.body.classList.toggle('hasmap', !!state.map);
}
$('#steps').addEventListener('click', e => { const b = e.target.closest('button'); if (b && !b.disabled) go(b.dataset.step); });
// ---------- routing an order ----------
const tick = () => new Promise(r => setTimeout(r, 0));
async function readLines(canvas, worker) {
  const { data } = await worker.recognize(canvas, {}, { blocks: true });
  const out = [];
  for (const b of data.blocks || []) for (const p of b.paragraphs || []) for (const l of p.lines || []) {
    const ws = (l.words || []).filter(w => (w.text || '').trim());
    if (ws.length) out.push({ t: ws.map(w => w.text.trim()).join(' '), y: (l.bbox.y0 + l.bbox.y1) / 2, b: l.bbox });
  }
  return out;
}
// Read Spark's Shopping Preview screenshots (a long scrolling screenshot is fine): each item's name, aisle, section and quantity.
// With merge, the screenshots are of the order's current list in the middle of a shop: items already in the order keep
// their check marks, new ones are added and the rest of the route is planned again from the last stop checked off.
async function readOrder(files, { merge = false } = {}) {
  const o = state.order, prev = o.result;
  merge = merge && o.items.length > 0;
  o.reading = { note: 'Starting', done: 0, total: 0, merge }; if (!merge) o.result = null; renderPanel();
  const T = { t0: performance.now() }, lap = n => { T[n] = Math.round(performance.now() - T.t0); };
  let pairs = null;
  try {
    if (!ocrB) { o.reading.note = 'Loading the text reader (about 11 MB, once)'; renderReading(); }
    pairs = await getPairs(t => { o.reading.note = t; renderReading(); });
    lap('init');
    const readers = pairs.flat();
    await Promise.all(readers.map(w => w.setParameters({ tessedit_pageseg_mode: '4' })));
    const raw = [], jobs = [], shots = [];
    for (const f of files) {
      const img = await loadImage(URL.createObjectURL(f)), shot = shots.length;
      const W = img.naturalWidth, H = img.naturalHeight, x0 = Math.round(W * 0.27), cw = W - x0;   // skip the product photos
      const k = Math.min(3, Math.max(1, 1100 / cw));
      // dark pixels in each row of the text column, in four bands: to cut parts between lines of text, and to line up overlapping shots
      const ink = new Uint32Array(H), prof = new Uint16Array(H * 4);
      for (let y = 0; y < H; y += 2000) {
        const h = Math.min(2000, H - y), c = canvasOf(cw, h), g = c.getContext('2d', { willReadFrequently: true });
        g.fillStyle = '#fff'; g.fillRect(0, 0, cw, h); g.drawImage(img, x0, y, cw, h, 0, 0, cw, h);
        const d = g.getImageData(0, 0, cw, h).data;
        for (let r = 0; r < h; r++) {
          let n = 0;
          for (let x = 0, q = r * cw * 4; x < cw; x++, q += 4) if (d[q] + d[q + 1] + d[q + 2] < 600) { n++; prof[(y + r) * 4 + ((x * 4 / cw) | 0)]++; }
          ink[y + r] = n;
        }
      }
      shots.push({ img, W, H, prof });
      const target = Math.round(1800 / k);
      for (let y = 0; y < H;) {
        let end = Math.min(H, y + target);
        if (end < H) { let bv = Infinity, best = end; for (let r = end; r > y + target * 0.6; r--) if (ink[r] < bv) { bv = ink[r]; best = r; if (!bv) break; } end = best; }
        jobs.push({ img, x0, cw, k, y, h: end - y, im: shot });
        y = end;
      }
    }
    o.reading.total = jobs.length;
    lap('prep');
    const runJob = async (j, w) => {
      const c = canvasOf(Math.round(j.cw * j.k), Math.round(j.h * j.k)), g = c.getContext('2d');
      g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
      g.drawImage(j.img, j.x0, j.y, j.cw, j.h, 0, 0, c.width, c.height);
      for (const l of await readLines(c, w)) raw.push({ t: l.t, ly: j.y + l.y / j.k, img: j.img, im: j.im, box: [j.x0 + l.b.x0 / j.k, j.y + l.b.y0 / j.k, j.x0 + l.b.x1 / j.k, j.y + l.b.y1 / j.k] });
      o.reading.done++; o.reading.note = `Reading part ${Math.min(jobs.length, o.reading.done + 1)} of ${jobs.length}`; renderReading();
    };
    o.reading.note = `Reading part 1 of ${jobs.length}`; renderReading();
    let next = 0;                                     // every reader takes the next part as soon as it's free
    await Promise.all(readers.map(async w => { while (next < jobs.length) await runJob(jobs[next++], w); }));
    lap('first');
    // Put the shots one after another. Where one starts partway down the last (they overlap), line them up by their pixels
    // and keep each overlapping line once, so nothing is read twice.
    const place = [];
    for (let i = 0; i < shots.length; i++) {
      const S = shots[i];
      if (!i) { place.push({ off: 0, from: 0, to: S.H, grp: 0 }); continue; }
      const P = shots[i - 1], pp = place[i - 1], ov = S.W === P.W ? shotOverlap(P, S) : null;
      if (ov) {
        const mid = ov.d + ov.L / 2;
        pp.to = Math.min(pp.to, mid);
        place.push({ off: pp.off + ov.d - ov.top, from: ov.top + ov.L / 2, to: S.H, grp: pp.grp });
      } else place.push({ off: pp.off + P.H + 1000, from: 0, to: S.H, grp: pp.grp + 1 });
    }
    o.stitch = place.map(q => ({ ...q }));
    // the coloured letter badge on each item, for orders shopped together
    const badges = [];
    shots.forEach((S, i) => { try { for (const b of findBadges(S.img)) if (b.y >= place[i].from && b.y < place[i].to) badges.push({ y: place[i].off + b.y, letter: b.letter, grp: place[i].grp }); } catch (e) { /* letters are a convenience */ } });
    const lines = raw.filter(l => l.ly >= place[l.im].from && l.ly < place[l.im].to).map(l => ({ ...l, y: place[l.im].off + l.ly, grp: place[l.im].grp }));
    lines.sort((a, b) => a.y - b.y);
    // Each item is a name, an "Aisle X | Section N" line, then a row with the price and quantity.
    const isPrice = l => PRICE_RE.test(l.t) || QTY_RE.test(l.t);
    for (const l of lines) { l.aisleM = l.t.match(AISLE_RE); l.price = !l.aisleM && isPrice(l); }
    // A price row with no aisle line above it means the aisle line was misread: look again at the line just above
    const cands = [];
    for (let k = 0, seen = false; k < lines.length; k++) {
      const l = lines[k];
      if (k && l.grp !== lines[k - 1].grp) seen = false;
      if (l.aisleM) seen = true;
      else if (l.price) {
        if (!seen) { const up = lines[k - 1]; if (up && up.grp === l.grp && !up.price && !up.aisleM) { up.cand = true; cands.push(up); } }
        seen = false;
      }
    }
    // A second, closer look at every aisle line, read two ways, so thin digits ("11") aren't lost
    const aisles = lines.filter(l => l.aisleM);
    await closeReads([...aisles, ...cands], pairs);
    lap('aisles');
    for (const l of cands) { const m = (l.alt || []).map(x => x.match(AISLE_RE)).find(Boolean); if (m) { l.aisleM = m; l.recovered = true; aisles.push(l); } }
    aisles.sort((a, b) => a.y - b.y);
    o.timing = T;
    o.lines = lines.map(l => Math.round(l.y) + ' ' + l.t + (l.alt ? ' || ' + l.alt.join(' || ') : ''));       // what the reader saw, for checking
    const items = mergeShots(parseOrder(lines, badges)), secs = Math.round((performance.now() - T.t0) / 1000);
    try { itemPhotos(items, shots); } catch (e) { /* photos are a convenience */ }
    for (const it of items) delete it.ph;
    if (merge) {
      o.reading = null; o.result = prev;
      if (!items.length) { o.note = "No items found in those screenshots. Check that they show the item list with each item's aisle and section."; }
      else {
        const added = mergeItems(items);
        logRead({ n: items.length, secs, update: true, added: added.length, names: added.map(it => it.name).slice(0, 20) });
        flash(added.length ? `${added.length} new item${added.length === 1 ? '' : 's'} added` : 'No new items: everything in those screenshots is already on the list');
        if (added.length && o.result) { o.stale = false; reroute(); return; }
      }
    } else {
      if (o.items.length) logEnd('replaced');
      o.items = items; o.done = {}; o.pins = {}; o.open = null; o.result = null; o.stale = false; o.cameIn = -1; o.reading = null; o.readSecs = secs;
      o.note = items.length ? '' : "No items found. Check that the screenshots show the item list with each item's aisle and section.";
      if (items.length) { logStart('screenshots'); logRead({ n: items.length, secs }); } else saveOrder();
    }
  } catch (e) { o.reading = null; if (merge) o.result = prev; o.note = 'Could not read those screenshots.'; }
  finally { try { await Promise.all([ocrB, ocrF].map(w => w.setParameters({ tessedit_pageseg_mode: '11' }))); } catch (e) { /* the map reader sets it again */ } }
  renderPanel(); draw();
}
// Add the items a newer read of the list has that the order doesn't: same aisle and section, and a name that mostly
// matches, counts as the same item. Nothing is removed (a list of what's left to pick won't show what's in the cart).
function mergeItems(fresh) {
  const o = state.order, words = s => new Set((s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(w => w.length > 1).slice(0, 8));
  const same = (a, b) => {
    if (+a.sec !== +b.sec) return false;
    const A = words(a.name), B = words(b.name);
    let k = 0; for (const w of A) if (B.has(w)) k++;
    const share = A.size && B.size ? k / Math.min(A.size, B.size) : null;
    if (fixCode(a.code) === fixCode(b.code)) return share === null || share >= 0.6;
    return share !== null && k >= 3 && share >= 0.8;      // same name and section: the aisle was misread in one of the two reads
  };
  const used = new Set(), added = [], t = Date.now();
  for (const it of fresh) {
    const m = o.items.find(x => !used.has(x.id) && same(x, it));
    if (m) { used.add(m.id); if (it.perLb) m.perLb = true; if (it.qty) m.qty = it.qty; continue; }
    const n = { ...it, added: t }; o.items.push(n); added.push(n);
  }
  return added;
}
// Read each aisle line up close, two ways (grey with the best model, black-and-white with the fast one), a pair of readers per line.
async function closeReads(jobs, pairs) {
  if (!jobs.length) return;
  const o = state.order;
  await Promise.all(pairs.flat().map(w => w.setParameters({ tessedit_pageseg_mode: '7' })));
  let next = 0, done = 0;
  const one = async (j, [wb, wf]) => {
    const img = j.img, x0 = Math.max(0, Math.floor(j.box[0] - 4)), y0 = Math.max(0, Math.floor(j.box[1] - 4)), x1 = Math.min(img.naturalWidth, Math.ceil(j.box[2] + 4)), y1 = Math.min(img.naturalHeight, Math.ceil(j.box[3] + 4)), w = x1 - x0, h = y1 - y0;
    j.alt = [];
    if (w < 4 || h < 4) return;
    const k2 = Math.min(6, Math.max(1.5, 64 / h));
    const mk = () => { const c = canvasOf(Math.round(w * k2) + 40, Math.round(h * k2) + 40), g = c.getContext('2d', { willReadFrequently: true }); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.imageSmoothingQuality = 'high'; g.drawImage(img, x0, y0, w, h, 20, 20, w * k2, h * k2); return [c, g]; };
    const [c1] = mk(), [c2, g2] = mk();
    const id = g2.getImageData(0, 0, c2.width, c2.height), d = id.data;
    for (let q = 0; q < d.length; q += 4) { const v = d[q] + d[q + 1] + d[q + 2] < 3 * 185 ? 0 : 255; d[q] = d[q + 1] = d[q + 2] = v; }
    g2.putImageData(id, 0, 0);
    const [r1, r2] = await Promise.all([wb.recognize(c1), wf.recognize(c2)]);
    j.alt = [r1.data.text, r2.data.text].map(t => String(t || '').replace(/\s+/g, ' ').trim());
  };
  o.reading.note = `Double-checking aisles (1 of ${jobs.length})`; renderReading();
  await Promise.all(pairs.map(async pr => { while (next < jobs.length) { await one(jobs[next++], pr); done++; o.reading.note = `Double-checking aisles (${Math.min(jobs.length, done + 1)} of ${jobs.length})`; renderReading(); } }));
}
// Where shot B's list continues shot A's: the row of A where B's first content row sits, past any bar fixed at the top or bottom of the screen.
function shotOverlap(A, B) {
  const H = Math.min(A.H, B.H), INK = 6;
  const rowInk = (S, y) => S.prof[y * 4] + S.prof[y * 4 + 1] + S.prof[y * 4 + 2] + S.prof[y * 4 + 3];
  const same = (ya, yb) => { for (let b = 0; b < 4; b++) if (Math.abs(A.prof[ya * 4 + b] - B.prof[yb * 4 + b]) > 2) return false; return true; };
  // a bar fixed on screen: inked rows that match at the same height in both shots (blank rows say nothing either way)
  const fixedRun = (rowA, rowB) => { let last = -1, miss = 0; for (let r = 0; r < H * 0.3 && miss < 40; r++) { if (!same(rowA(r), rowB(r))) miss++; else if (rowInk(A, rowA(r)) >= INK) { last = r; miss = 0; } } return last + 1; };
  let top = fixedRun(r => r, r => r);
  const bot = fixedRun(r => A.H - 1 - r, r => B.H - 1 - r);
  while (top < B.H - bot && rowInk(B, top) < INK) top++;                 // B's list starts at its first inked row below the bar
  const minL = Math.max(40, Math.round(H * 0.03));
  const score = (d, step) => {
    let L = Math.min(A.H - bot - d, B.H - bot - top);
    while (L > minL && rowInk(A, d + L - 1) < INK) L--;                    // A's blank tail may be padding above its bottom bar
    if (L < minL) return null;
    let diff = 0, ink = 0;
    for (let r = 0; r < L; r += step) for (let b = 0; b < 4; b++) { const a = A.prof[(d + r) * 4 + b], c = B.prof[(top + r) * 4 + b]; diff += Math.abs(a - c); ink += a + c; }
    return { d, L, s: diff / Math.max(1, ink), ink: ink * step };
  };
  let best = null, second = null;
  for (let d = top; d <= A.H - bot - minL; d++) {
    const r = score(d, 1 + Math.floor(Math.min(A.H, B.H) / 1600));
    if (!r || r.ink <= r.L * 4) continue;
    if (!best || r.s < best.s) { if (best && Math.abs(best.d - d) > 8) second = best; best = r; }
    else if (Math.abs(r.d - best.d) > 8 && (!second || r.s < second.s)) second = r;
  }
  if (!best) return null;
  const fine = score(best.d, 1);
  // a clear match, and not one that a repeated line elsewhere matches nearly as well
  return fine && fine.s < 0.04 && (!second || second.s > Math.max(0.03, 3 * fine.s)) ? { d: fine.d, L: fine.L, top, bot } : null;
}
const PRICE_RE = /\$\s?\d/;
const PER_LB = /\$\s?\d[\d.,]*\s*\/\s*[l1I|i]\s?b\b|\bper\s+[l1I|]b\b/i;   // a price per pound, as read: "$2.08/lb", "$0.5 / Ib"
const QTY_RE = /\b[qgac][tf][yvj]\s*[:.]?\s*([0-9IlSZOo]{1,3})\b/i;
function renderReading() { const el2 = $('#readNote'); if (el2 && state.order.reading) el2.textContent = state.order.reading.note; }
const validCode = c => /^[A-Z]{1,3}\d{1,4}$/.test(c);
const fixCode = raw => {
  let t = String(raw || '').toUpperCase().replace(/[^A-Z0-9?]/g, '');
  const m = t.match(/^([A-Z]{1,3})([0-9OIL?]{1,4})$/);
  if (m) t = m[1] + m[2].replace(/O/g, '0').replace(/[IL]/g, '1');
  return t;
};
// Is this aisle on the map: the label itself, or for an even number the back of the shelf before it
// Display codes: a kind and a number (GR1, GR2). Each number is its own place in the store, so each is painted on its
// own. A kind seen with one number is taken to have the next as well (BK1 means there's a BK2), so every kind offers
// at least 1 and 2, and more only when your paint, an order or a learned section count shows a higher number.
function displayKinds() {
  const m = state.marks, ks = new Set(ZONES.map(x => x[0]));
  for (const k of [...Object.keys(m.zones.cells), ...Object.keys(m.lines)]) if (pre(k)) ks.add(pre(k));
  return [...ks];
}
function displayPalette() {
  const m = state.marks, kinds = displayKinds(), top = Object.fromEntries(kinds.map(k => [k, 2]));
  const seen = [...Object.keys(m.zones.cells), ...Object.keys(m.lines), ...Object.keys(m.secSeen || {}), ...(state.order && state.order.items || []).map(it => fixCode(it.code))];
  for (const c of seen) { const k = pre(c || ''), n = num(c || ''); if (k in top && n >= 1 && n <= 20 && validCode(c)) top[k] = Math.max(top[k], n); }
  const out = [];
  for (const k of kinds) {
    const info = ZONES.find(x => x[0] === k), name = info ? info[1].toLowerCase() : '';
    if ((m.zones.cells[k] && m.zones.cells[k].size) || (m.lines[k] && m.lines[k].length) || state.sel.zone === k) out.push({ code: k, kind: k, name, any: true });   // one area for a whole row of the kind (or an older map)
    for (let n = 1; n <= top[k]; n++) out.push({ code: k + n, kind: k, name });
  }
  return out;
}
const isDisplayKind = k => displayKinds().includes(k);
// The painted area a display code goes to: its own (GR2) if you painted one, else its kind's (GR) on an older map
function zoneKey(code) {
  const c = state.marks.zones.cells, own = c[code], kind = c[pre(code)];
  return own && own.size ? code : kind && kind.size ? pre(code) : null;
}
function onMapCode(code) {
  if (!validCode(code)) return false;
  if (isSams()) return state.marks.codes.some(c => c.c === code || c.c.startsWith(code + '-'));   // any section's label, or the aisle marked by hand
  const m = state.marks, p = pre(code), n = num(code), shelf = p + (n % 2 ? n : n - 1);
  return m.codes.some(c => c.c === code || c.c === shelf) || !!zoneKey(code);
}
// The aisle as printed, e.g. "GR1", "AP11 |", "A1?". The bar before "Section" is sometimes read as I, l or 1.
function readCode(raw) {
  const t = String(raw).toUpperCase().replace(/\s+/g, '').replace(/[|!:\[\]\/\\.,;]+$/, '');
  const m = t.match(/^([A-Z]{1,3})(.*)$/);
  if (!m) return { code: t || '?', note: '' };
  const p = m[1], rest = m[2];
  // A digit read as a look-alike letter ("ACS" for AC5, "A1S" for A15): taken only if that makes an aisle on this map
  const look = r => r.replace(/O/g, '0').replace(/[IL|!]/g, '1').replace(/S/g, '5').replace(/Z/g, '2').replace(/B/g, '8').replace(/G/g, '6');
  if (!/^[0-9OIL|!]+$/.test(rest)) {
    for (let k = 0; k <= 2 && k < p.length; k++) {
      const p2 = p.slice(0, p.length - k), r2 = p.slice(p.length - k) + rest;
      if (r2 && /^[0-9OILSZBG|!]+$/.test(r2) && onMapCode(p2 + look(r2))) return { code: p2 + look(r2), note: `read as ${p + rest}` };
    }
    return { code: p + (rest.replace(/[^0-9?]/g, '?') || '?'), note: '' };   // an unclear character: you check it
  }
  const digits = r => r.replace(/O/g, '0').replace(/[IL|!]/g, '1');
  const full = p + digits(rest);
  if (onMapCode(full) || rest.length === 1) return { code: full, note: '' };
  for (let cut = rest.length - 1; cut >= 1; cut--) {
    if (!/[IL|!1]/.test(rest[cut])) break;
    const c = p + digits(rest.slice(0, cut));
    if (onMapCode(c)) return { code: c, note: `read as ${p + rest}` };
  }
  return { code: full, note: '' };
}
const AISLE_RE = /A[il1|]s[il1|]e\s*:?\s*(.{1,12}?)\s*S[eo]c[tf][il1]on\s*:?\s*([0-9OIl]{1,4})/i;
// Up to three reads of one aisle line: the closer read first, then the first pass, then the other close read. Most votes wins; a tie is flagged.
function voteAisle(reads) {
  const tally = vals => { const m = new Map(); for (const v of vals) m.set(v, (m.get(v) || 0) + 1); return [...m.entries()].sort((a, b) => b[1] - a[1]); };
  const rc = reads.map(r => readCode(r[1])), codes = rc.map(r => r.code);
  const secs = reads.map(r => +r[2].replace(/O/gi, '0').replace(/[Il]/g, '1') || 0).filter(v => v > 0);
  const onMap = codes.filter(onMapCode), valid = codes.filter(validCode);
  const tc = tally(onMap.length ? onMap : valid), ts = tally(secs), check = [];
  // thin repeated digits ("11") are the ones that go missing, so a read with one more digit wins
  const dropped = (a, b) => { a = String(a); b = String(b); return a.length === b.length + 1 && [...a].some((_, i) => a.slice(0, i) + a.slice(i + 1) === b); };
  const choose = t => { let v = t[0][0]; const longer = t.find(([x]) => dropped(x, v)); return longer ? longer[0] : v; };
  const code = tc.length ? choose(tc) : codes[0];
  if (tc.length > 1) check.push(`aisle could be ${[code, ...tc.map(x => x[0]).filter(x => x !== code)].join(' or ')}`);
  const sec = ts.length ? +choose(ts) : 1;
  if (ts.length > 1) check.push(`section could be ${[sec, ...ts.map(x => x[0]).filter(x => x !== sec)].join(' or ')}`);
  const note = (rc.find(r => r.code === code && r.note) || {}).note || '';
  return { code, sec, check: check.join('; '), note };
}
// Spark marks each item of a batch with a coloured letter in a circle, left of the price: yellow A, light blue B, pink C
// Each item's product photo, cut from the screenshot: the picture left of its aisle line, as a small square JPEG.
// Within a band around the aisle line, the rows with anything drawn in them that run through the line's height are the
// photo (the white card around it is skipped), then its columns; the coloured order badge on its corner comes along.
function itemPhotos(items, shots) {
  for (const it of items) {
    const ph = it.ph, S = ph && shots[ph.s]; if (!S) continue;
    const W = S.W, H = S.H, g = ph.gap || 30;
    const x0 = Math.round(W * 0.01), x1 = Math.round(Math.min(ph.x - W * 0.015, W * 0.4)), y0 = Math.max(0, Math.round(ph.ly - 4.5 * g)), y1 = Math.min(H, Math.round(ph.ly + 3.5 * g));
    const w = x1 - x0, h = y1 - y0; if (w < 20 || h < 20) continue;
    const c = canvasOf(w, h), cx = c.getContext('2d', { willReadFrequently: true });
    cx.drawImage(S.img, x0, y0, w, h, 0, 0, w, h);
    const d = cx.getImageData(0, 0, w, h).data, ink = (x, y) => { const p = (y * w + x) * 4, r = d[p], gg = d[p + 1], b = d[p + 2]; return (r + gg + b) / 3 < 236 || Math.max(r, gg, b) - Math.min(r, gg, b) > 28; };
    const rows = new Uint16Array(h);
    for (let y = 0; y < h; y++) { let n = 0; for (let x = 0; x < w; x += 2) if (ink(x, y)) n++; rows[y] = n; }
    // the run of drawn rows nearest the aisle line, bridging gaps of a few blank rows (white parts of a photo)
    // a row drawn nearly all the way across is the line between two items' cards: the photo stops there
    const mid = Math.round(ph.ly - y0), line = y => rows[y] >= 0.8 * (w / 2), on = y => rows[y] >= 2 && !line(y);
    let a = -1;
    for (let r = 0; r < h && a < 0; r++) for (const y of [mid - r, mid + r]) if (y >= 0 && y < h && on(y)) { a = y; break; }
    if (a < 0) continue;
    let top = a, bot = a, gap = 0;
    for (let y = a - 1; y >= 0; y--) { if (line(y)) break; if (on(y)) { top = y; gap = 0; } else if (++gap > g * 0.6) break; }
    gap = 0;
    for (let y = a + 1; y < h; y++) { if (line(y)) break; if (on(y)) { bot = y; gap = 0; } else if (++gap > g * 0.6) break; }
    let left = w, right = -1;
    for (let y = top; y <= bot; y++) for (let x = 0; x < w; x++) if (ink(x, y)) { if (x < left) left = x; if (x > right) right = x; }
    const bw = right - left + 1, bh = bot - top + 1;
    if (right < 0 || bw < g || bh < g || bw > w * 1.01 || bh > 7 * g) continue;
    const side = Math.max(bw, bh), sx = x0 + left + bw / 2 - side / 2, sy = y0 + top + bh / 2 - side / 2, out = 96;
    const o = canvasOf(out, out), og = o.getContext('2d');
    og.fillStyle = '#fff'; og.fillRect(0, 0, out, out);
    og.drawImage(S.img, sx, sy, side, side, 0, 0, out, out);
    it.img = o.toDataURL('image/jpeg', 0.72);
  }
}
function findBadges(img) {
  const W = img.naturalWidth, H = img.naturalHeight, bw = Math.max(16, Math.round(W * 0.16)), out = [];
  const dmin = W * 0.03, dmax = W * 0.09, band = 3000, pad = Math.ceil(dmax * 1.5);
  for (let y0 = 0; y0 < H; y0 += band) {
    const ya = Math.max(0, y0 - pad), yb = Math.min(H, y0 + band + pad), h = yb - ya;
    const c = canvasOf(bw, h), g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(img, 0, ya, bw, h, 0, 0, bw, h);
    const d = g.getImageData(0, 0, bw, h).data, lab = new Uint8Array(bw * h);
    for (let i = 0, p = 0; i < bw * h; i++, p += 4) {
      const r = d[p], gg = d[p + 1], b = d[p + 2];
      if (r >= 215 && gg >= 175 && gg <= 245 && b >= 60 && b <= 170 && r - b >= 70) lab[i] = 1;          // yellow: A
      else if (b >= 210 && gg >= 180 && gg <= 245 && r >= 70 && r <= 180 && b - r >= 45) lab[i] = 2;    // light blue: B
      else if (r >= 200 && gg >= 80 && gg <= 150 && b >= 105 && b <= 175 && r - gg >= 80 && b - gg >= 10) lab[i] = 3;   // pink: C
    }
    const seen = new Uint8Array(bw * h), stack = new Int32Array(bw * h);
    for (let s0 = 0; s0 < bw * h; s0++) {
      if (!lab[s0] || seen[s0]) continue;
      const L = lab[s0]; let sp = 0, n = 0, x0 = bw, x1 = 0, y0b = h, y1 = 0;
      stack[sp++] = s0; seen[s0] = 1;
      while (sp) {
        const i = stack[--sp], x = i % bw, y = (i - x) / bw; n++;
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0b) y0b = y; if (y > y1) y1 = y;
        for (const j of [x > 0 ? i - 1 : -1, x < bw - 1 ? i + 1 : -1, y > 0 ? i - bw : -1, y < h - 1 ? i + bw : -1]) if (j >= 0 && !seen[j] && lab[j] === L) { seen[j] = 1; stack[sp++] = j; }
      }
      const w = x1 - x0 + 1, hh = y1 - y0b + 1, fill = n / (w * hh), cy = ya + (y0b + y1) / 2;
      if (w < dmin || w > dmax || hh < dmin || hh > dmax || Math.abs(w - hh) > 0.25 * Math.max(w, hh) || fill < 0.45 || fill > 0.88 || (x0 + x1) / 2 > W * 0.14) continue;
      if (cy < y0 || cy >= y0 + band) continue;            // the band that owns its centre reports it
      // a badge has its dark letter in the middle; a yellow banana or a blue bag doesn't
      let dark = 0, tot = 0;
      for (let y = Math.round(y0b + hh * 0.25); y <= y0b + hh * 0.75; y++) for (let x = Math.round(x0 + w * 0.3); x <= x0 + w * 0.7; x++) { const q = (y * bw + x) * 4; tot++; if (d[q] + d[q + 1] + d[q + 2] < 3 * 120) dark++; }
      if (!tot || dark / tot < 0.06) continue;
      out.push({ y: cy, x: (x0 + x1) / 2, letter: 'ABC'[L - 1] });
    }
  }
  // badges line up in one column; with several found, drop any that sit off it
  if (out.length >= 3) { const mx = median(out.map(b => b.x)); return out.filter(b => Math.abs(b.x - mx) <= W * 0.02); }
  return out;
}
function parseOrder(lines, badges = []) {
  const items = [], skip = /^(\$|perishable\b|shopping preview|start shopping|qty\b|substitut|item location\b|location unavailable|some location pins|dismiss\s*$)|^(show|hide) map\s*$|^[\W\d_]*$/i;
  const gaps = []; for (let i = 1; i < lines.length; i++) { const g = lines[i].y - lines[i - 1].y; if (g > 0 && g < 200) gaps.push(g); }
  gaps.sort((a, b) => a - b);
  const lineGap = gaps.length ? gaps[gaps.length >> 2] : 30;           // spacing inside an item's name; between items is wider
  // anything like an "Aisle X | Section N" line, however badly read (or read again up close)
  const aisleish = x => /a[il1|]s[il1|]e|sect|secti|\|/i.test([x.t, ...(x.alt || [])].join(' '));
  const nameOf = (since, y) => {                                      // the lines right above, with no big gap
    const nm = [];
    for (let i = since.length - 1; i >= 0 && nm.length < 3; i--) {
      if (y - since[i].y > lineGap * 1.8) break;
      y = since[i].y;
      if (!(since[i].cand && aisleish(since[i])) && !skip.test(since[i].t.trim())) nm.unshift(since[i].t);   // a name line looked at as a possible aisle line stays in the name
    }
    return nm.join(' ').replace(/\s+/g, ' ').replace(/^[^A-Za-z0-9]*([A-Z]{1,3}\s*[—–-]+\s*)?/, '').trim();
  };
  const id = () => Math.random().toString(36).slice(2, 9);
  let since = [], open = false;
  for (let k = 0; k < lines.length; k++) {
    const l = lines[k];
    if (k && l.grp !== lines[k - 1].grp) { since = []; open = false; }
    if (l.aisleM) {
      const alt = l.recovered ? [] : (l.alt || []).map(x => x.match(AISLE_RE));
      const v = voteAisle([alt[0], l.aisleM, alt[1]].filter(Boolean));
      const cold = since.some(x => /perish/i.test(x.t));
      items.push({ id: id(), name: nameOf(since, l.y) || 'Item', code: v.code, sec: v.sec, im: l.grp, y: l.y, ...(l.box && l.im != null ? { ph: { s: l.im, ly: l.ly, x: l.box[0], gap: lineGap } } : {}), ...(cold ? { cold: true } : {}), ...(v.note ? { read: v.note } : {}), ...(v.check ? { check: v.check } : {}) });
      since = []; open = true; continue;
    }
    if (l.price) {
      const perLb = PER_LB.test([l.t, ...(l.alt || [])].join(' '));          // "$0.5/lb": sold by weight, weighed at the scale
      if (open && perLb && items.length) items[items.length - 1].perLb = true;
      const qm = QTY_RE.exec([l.t, ...(l.alt || [])].join(' ')), qty = qm ? +qm[1].replace(/[Il]/g, '1').replace(/S/g, '5').replace(/Z/g, '2').replace(/[Oo]/g, '0') || 0 : 0;   // "$3.82 qty 2"
      if (open && qty > 1 && items.length) items[items.length - 1].qty = qty;
      // an item whose aisle line couldn't be read at all: keep it, flagged, rather than dropping it
      // When Spark doesn't know where an item is, its card has no aisle line at all, just the name and the price (the
      // item screen says "Item location unavailable"). So: nothing between the name and the price that looks like an
      // aisle line means no location; something that does means the reader couldn't make it out. (The banner "Some
      // location pins are unavailable" says nothing about one item: it also shows for painted ones like GR and FT.)
      if (!open) { const name = nameOf(since, l.y), na = since.some(x => /location\s*unavailable/i.test(x.t)) || !since.some(aisleish); if (name) items.push({ id: id(), name, code: '', sec: 1, im: l.grp, y: l.y, ...(since.some(x => /perish/i.test(x.t)) ? { cold: true } : {}), ...(perLb ? { perLb: true } : {}), ...(qty > 1 ? { qty } : {}), ...(na ? { noloc: true } : { check: "aisle line couldn't be read" }) }); }
      since = []; open = false; continue;
    }
    since.push(l);
  }
  // each badge belongs to the item whose aisle line sits just above it
  for (const b of badges) {
    let best = null, bd = Infinity;
    for (const it of items) {
      if (it.im !== b.grp) continue;
      const dy = b.y - it.y; if (dy < -lineGap * 1.2 || dy > lineGap * 4) continue;
      const sc = Math.abs(dy - lineGap * 0.5); if (sc < bd) { bd = sc; best = it; }
    }
    if (best && (!best.letter || bd < best.lb)) { best.letter = b.letter; best.lb = bd; }
  }
  return items.map(({ y, lb, ...it }) => it);
}
// Shots that overlap but couldn't be lined up by their pixels: where the end of one shot's list matches the start of the next item for item, keep one copy.
function mergeShots(items) {
  const words = s => new Set((String(s).toLowerCase().match(/[a-z0-9]+/g) || []).filter(w => w.length > 1));
  const nameSim = (a, b) => { const A = words(a), B = words(b); if (A.size < 3 || B.size < 3) return false; let n = 0; for (const w of A) if (B.has(w)) n++; return n / (A.size + B.size - n) >= 0.85; };
  const same = (a, b) => a.code === b.code && a.sec === b.sec && (a.letter || '') === (b.letter || '') && nameSim(a.name, b.name);
  const best = (a, b) => {                      // one item from two copies: the fuller name
    const m = { ...a };
    if (b.name.length > a.name.length) m.name = b.name;
    if (b.perLb) m.perLb = true;
    if (b.qty && !a.qty) m.qty = b.qty;
    return m;
  };
  const shots = []; for (const it of items) (shots[it.im] = shots[it.im] || []).push(it);
  let out = [];
  for (const sh of shots) {
    if (!sh) continue;
    const prev = out.filter(it => it.im === (out.length ? out[out.length - 1].im : -1));
    let k = Math.min(prev.length, sh.length);
    for (; k > 0; k--) { let ok = true; for (let i = 0; i < k && ok; i++) ok = same(prev[prev.length - k + i], sh[i]); if (ok) break; }
    for (let i = 0; i < k; i++) { const at = out.length - k + i; out[at] = best(out[at], sh[i]); }
    out = out.concat(sh.slice(k));
  }
  return out.map(({ im, ...it }) => it);
}
const orderKey = () => 'sfs-order-' + (state.store.id || 'new');
function saveOrder() {
  const o = state.order;
  try { localStorage.setItem(orderKey(), JSON.stringify({ items: o.items, start: o.start, end: o.end, cold: o.cold, pins: o.pins, done: o.done, picked: o.picked || {}, flags: o.flags || {}, reviewed: !!o.reviewed, readSecs: o.readSecs || 0, cameIn: o.cameIn >= 0 ? o.cameIn : -1, log: o.log || null })); } catch (e) { /* this browser keeps no notes */ }
}
function loadOrder() {
  try {
    const d = JSON.parse(localStorage.getItem(orderKey()) || 'null');
    // Opening a store shows its home (a new order first, then the last one) unless an order is under way: one with
    // stops still to check off, touched in the last two hours, so the phone closing the app mid-shop costs nothing
    const live = d && Array.isArray(d.items) && d.items.some(it => !(d.done || {})[it.id]) && d.log && Date.now() - (d.log.updated || 0) < 2 * 3600e3;
    if (d && Array.isArray(d.items)) Object.assign(state.order, { home: d.items.length > 0 && !live, items: d.items, start: d.start || 'auto', end: d.end || 'auto', cold: d.cold !== undefined ? !!d.cold : settings.coldLast, pins: d.pins || {}, done: d.done || {}, picked: d.picked || {}, flags: d.flags || {}, reviewed: !!d.reviewed, readSecs: d.readSecs || 0, cameIn: Number.isInteger(d.cameIn) ? d.cameIn : -1, log: d.log && d.log.id ? d.log : null });
  } catch (e) { /* none saved */ }
}

// ---------- order log ----------
// Every order is kept on this phone: its items, each route and when each stop was checked off, so a finished order
// can be looked at later (and shared as a file for testing). The current order's entry is saved with the order and
// copied into storage as it changes; starting a new order closes it.
let logTimer = 0;
const logKey = id => 'log:' + id;
function logStart(src) {
  const t = Date.now();
  state.order.log = { v: 1, id: newId(), app: APP_VERSION, store: { id: state.store.id || '', name: state.store.name || '' }, started: t, updated: t, src, items: [], done: {}, events: [] };
}
// What the reader saw on a read (each line's height on the page, its text, and the close re-reads after ||), kept with the
// order so a misread can be traced. The line with the customer's name ("Name S. (23 items, 28 qty)") is blanked here.
function readerLines() {
  const ls = (state.order.lines || []).slice(0, 2000), txt = l => l.replace(/^-?\d+ /, ''), head = /\(\s*\d+\s+items?\b|\b\d+\s+items?,\s*\d+\s+qty/i;
  const out = ls.slice();
  ls.forEach((l, i) => {
    if (!head.test(txt(l))) return;
    out[i] = l.replace(/^(-?\d+) .*/, '$1 [order header]');
    if (i && txt(ls[i - 1]).split(/\s+/).length <= 4 && !/shopping preview/i.test(ls[i - 1])) out[i - 1] = ls[i - 1].replace(/^(-?\d+) .*/, '$1 [order header]');   // a name on its own line just above
  });
  return out;
}
function logRead(extra) {
  const o = state.order;
  if (!o.log) logStart('screenshots');
  o.log.reads = [...(o.log.reads || []), { t: Date.now(), app: APP_VERSION, update: !!extra.update, lines: readerLines() }].slice(-4);
  logEvent('read', { ...extra, app: APP_VERSION });
}
// A short fingerprint of the map's answers (labels, shelves, section ends, painted areas, doors, learned counts), stamped on
// each route: a report replayed on a map that has changed since shows a different stamp
function mapStamp() {
  if (!state.map) return '';
  const { saved, name, ...rest } = serialize(false), str = JSON.stringify(rest);
  let h = 0x811c9dc5; for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(16).padStart(8, '0');
}
function logEvent(e, extra = {}) {
  const o = state.order;
  if (!o.log) { if (!o.items.length) return; logStart('earlier'); }
  const L = o.log, t = Date.now();
  L.events.push({ t, e, ...extra });
  if (L.events.length > 500) L.events.splice(0, L.events.length - 500);
  L.items = o.items.map(it => ({ id: it.id, name: it.name || '', code: it.code || '', sec: it.sec, ...(it.cold ? { cold: 1 } : {}), ...(it.letter ? { letter: it.letter } : {}), ...(it.added ? { added: it.added } : {}), ...(it.perLb ? { perLb: 1 } : {}), ...(it.qty > 1 ? { qty: it.qty } : {}), ...(typeof it.under === 'boolean' ? { under: it.under } : {}), ...(typeof it.weigh === 'boolean' ? { weigh: it.weigh } : {}) }));
  L.done = { ...o.done }; L.picked = { ...(o.picked || {}) }; L.flags = JSON.parse(JSON.stringify(o.flags || {})); L.reviewed = !!o.reviewed; L.updated = t;
  if (state.store.name) L.store.name = state.store.name;
  saveOrder(); logPersist();
}
function logPersist(now) {
  clearTimeout(logTimer);
  const L = state.order.log; if (!L) return Promise.resolve();
  const copy = JSON.parse(JSON.stringify(L)), put = () => DB.put('kv', logKey(copy.id), copy).catch(() => { /* still saved with the current order */ });
  if (now) return put();
  logTimer = setTimeout(put, 800); return Promise.resolve();
}
function logEnd(how) {                        // the order is being replaced or cleared: close its entry
  const o = state.order, L = o.log; o.log = null;
  if (!L) return;
  clearTimeout(logTimer);
  if (!o.items.length && !L.items.length) { DB.del('kv', logKey(L.id)).catch(() => {}); return; }
  Object.assign(L, { ended: Date.now(), endedHow: how, done: { ...o.done }, updated: Date.now() });
  DB.put('kv', logKey(L.id), JSON.parse(JSON.stringify(L))).catch(() => { /* kept as long as storage allows */ });
}
async function pastOrders(storeId) {
  let rows = [];
  try { rows = (await DB.all('kv')).filter(([k]) => String(k).startsWith('log:')).map(([, v]) => v).filter(v => v && v.id); } catch (e) { /* storage unavailable */ }
  const cur = state.order.log;
  if (cur) rows = [cur, ...rows.filter(v => v.id !== cur.id)];
  return rows.filter(v => !storeId || v.store.id === storeId).sort((a, b) => b.started - a.started);
}
const clock = t => t ? new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '';
const mins = ms => { const m = Math.round(ms / 60000); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`; };
function logFacts(L) {
  const checks = Object.values(L.done || {}).filter(v => v > 1e12), first = checks.length ? Math.min(...checks) : 0, last = checks.length ? Math.max(...checks) : 0;
  const routes = L.events.filter(x => x.e === 'route'), firstRoute = routes[0], lastFull = [...routes].reverse().find(x => x.from !== 'here') || firstRoute;
  return { checks, first, last, routes, firstRoute, lastFull, added: L.items.filter(it => it.added).length };
}
function pastOrdersBox(storeId) {
  const box = el('div', { cls: 'pastlist' }, el('p', { cls: 'note', text: 'Loading' }));
  const fill = async () => {
    const rows = await pastOrders(storeId);
    if (!rows.length) { box.replaceChildren(el('p', { cls: 'note', text: 'No orders yet. Every order you read in is kept here, with its route and when each stop was checked off.' })); return; }
    box.replaceChildren(...rows.slice(0, 60).map(L => {
      const f = logFacts(L), cur = state.order.log && state.order.log.id === L.id;
      const bits = [`${L.items.length} item${L.items.length === 1 ? '' : 's'}`, f.first && f.last > f.first ? mins(f.last - f.first) + ' shopping' : '', f.added ? `${f.added} added` : ''].filter(Boolean).join(' · ');
      return el('button', { cls: 'pastrow', on: { click: () => showLog(L) } },
        el('span', { cls: 'grow' }, el('b', { text: `${fmtDate(L.started)}, ${clock(L.started)}` }), storeId ? null : el('span', { cls: 'note', text: L.store.name || 'Unnamed store' }), el('span', { cls: 'note', text: bits })),
        cur ? el('span', { cls: 'tag', text: 'Now' }) : null);
    }), el('button', { cls: 'btn alt small', text: 'Save all as a file', on: { click: () => shareLogs(rows) } }));
  };
  return el('details', { cls: 'past', on: { toggle: e => { if (e.target.open) fill(); } } }, el('summary', { text: storeId ? 'Past orders at this store' : 'Past orders' }), box);
}
function showLog(L) {
  const body = $('#dialogBody'), dlg = $('#dialog'), f = logFacts(L), cur = state.order.log && state.order.log.id === L.id;
  const byId = Object.fromEntries(L.items.map(it => [it.id, it]));
  const r0 = f.firstRoute;
  const lines = [
    `${L.items.length} item${L.items.length === 1 ? '' : 's'}${f.added ? `, ${f.added} added during the order` : ''}${L.src === 'typed' ? ', typed in' : ''}.`,
    r0 ? `Route at ${clock(r0.t)}: ${r0.stops} stops, about ${r0.feet ? r0.feet.toLocaleString() + ' ft' : '?'}${r0.spark ? ` (Spark's order: about ${r0.spark.toLocaleString()} ft)` : ''}, ${r0.start} to ${r0.end}.${f.routes.length > 1 ? ` Planned again ${f.routes.length - 1} time${f.routes.length === 2 ? '' : 's'} after that.` : ''}` : 'No route was planned.',
    f.first ? `First stop checked off at ${clock(f.first)}, last at ${clock(f.last)}${f.last > f.first ? `: ${mins(f.last - f.first)}` : ''}. ${f.checks.length} of ${L.items.length} items checked off.` : 'Nothing was checked off.',
    L.ended ? `Closed at ${clock(L.ended)}${L.endedHow === 'new' ? ' (new order)' : L.endedHow === 'replaced' ? ' (another order was read in)' : ''}.` : cur ? 'This is the order you have open now.' : '',
    f.checks.length ? 'Below: items in the order you checked them off, then the rest.' : '',
  ].filter(Boolean);
  // items in the order they were checked off (one number per check-off), then the rest in the latest planned order
  const seen = new Set(), rowsOut = [];
  const row = (it, n) => { seen.add(it.id); const t = L.done && L.done[it.id];
    rowsOut.push(el('li', {}, el('span', { cls: 'num', text: n ? String(n) : '·' }),
      el('span', { cls: 'grow' }, el('b', { text: `${it.code || '?'} · section ${it.sec}` }), el('span', { text: (it.letter ? it.letter + ': ' : '') + (it.name || 'Item') }),
        it.added ? el('span', { cls: 'tag', text: `Added ${clock(it.added)}` }) : null, it.cold ? el('span', { cls: 'tag cold', text: 'Cold' }) : null),
      el('span', { cls: 'note', text: t > 1e12 ? clock(t) : t ? 'done' : '' }))); };
  const checked = L.items.filter(it => L.done && L.done[it.id] > 1e12).sort((a, b) => L.done[a.id] - L.done[b.id]);
  let n = 0, lastT = 0;
  for (const it of checked) { const t = L.done[it.id]; if (t !== lastT) { n++; lastT = t; } row(it, n); }
  const latest = [...f.routes].reverse()[0];
  if (latest && latest.order) for (const ids of latest.order) for (const id of ids) if (byId[id] && !seen.has(id)) row(byId[id], 0);
  for (const it of L.items) if (!seen.has(it.id)) row(it, 0);
  const evText = x => ({ read: `Read ${x.n} items${x.update ? ` (update, ${x.added || 0} new)` : ''}${x.secs ? ` in ${x.secs} s` : ''}`, route: `Route${x.from === 'here' ? ' from where you were' : ''}: ${x.stops} stops, about ${x.feet ? x.feet.toLocaleString() : '?'} ft`,
    check: `Checked off ${x.where}`, uncheck: `Unchecked ${x.where}`, add: 'Added an item', remove: `Removed ${x.what || 'an item'}`, edit: `Changed ${x.what || 'an item'}`, here: 'Set where you are on the map', pin: `${x.what}`, moved: `Not here: ${x.what}`, finished: 'Last stop checked off', later: `Saved for the end: ${x.what}`, review: `Marked for review${x.what ? ': ' + x.what : ''}`, unreview: 'Unmarked for review', reviewnote: 'Review note', reviewed: 'Reviewed', checkout: x.what, plan: `${x.what}: ${({ end: 'left for the end', watch: 'look along the way', nowatch: 'stopped looking along the way', guess: 'best guess on the map' })[x.to] || x.to}`, notfound: `Couldn't find ${x.what || 'an item'}`, report: `Report saved${x.file ? ': ' + x.file : ''}` })[x.e] || x.e;
  body.classList.add('big');
  body.replaceChildren(el('h3', { text: `${L.store.name || 'Order'} · ${fmtDate(L.started)}, ${clock(L.started)}` }),
    ...lines.map(t => el('p', { text: t })),
    el('ol', { cls: 'stops past' }, ...rowsOut),
    el('details', {}, el('summary', { text: `Everything that happened (${L.events.length})` }), el('ul', { cls: 'list events' }, ...L.events.map(x => el('li', {}, el('span', { cls: 'note', text: clock(x.t) }), el('span', { text: evText(x) }))))),
    el('div', { cls: 'row' },
      !cur && state.map && state.store.id && L.store.id === state.store.id ? el('button', { cls: 'btn alt', text: 'Shop this list again', on: { click: () => { closeDlg(); shopAgain(L); } } }) : null,
      !cur ? el('button', { cls: 'btn danger', text: 'Delete', on: { click: () => { DB.del('kv', logKey(L.id)).catch(() => {}); closeDlg(); flash('Deleted'); renderPanel(); if (viewKind() === 'page') renderPage(); } } }) : null,
      el('button', { cls: 'btn alt', text: 'Close', on: { click: () => closeDlg() } })));
  const closeDlg = () => { dlg.classList.remove('on'); body.classList.remove('big'); };
  dlg.classList.add('on'); body.scrollTop = 0;
}
function shopAgain(L) {                       // load an old list as a new order (for trying the route again)
  const o = state.order;
  if (o.items.length) logEnd('replaced');
  Object.assign(o, { items: L.items.map(it => ({ id: newId().slice(0, 9), name: it.name, code: it.code, sec: it.sec, ...(it.cold ? { cold: true } : {}), ...(it.letter ? { letter: it.letter } : {}), ...(it.perLb ? { perLb: true } : {}), ...(it.qty > 1 ? { qty: it.qty } : {}), ...(typeof it.under === 'boolean' ? { under: it.under } : {}) })), result: null, done: {}, pins: {}, flags: {}, reviewed: false, reviewing: false, open: null, note: '', stale: false, cameIn: -1 });
  logStart('again'); o.log.from = L.id; logEvent('read', { n: o.items.length, again: L.id });
  renderAll(); flash('Loaded. Find the route when ready.');
}
async function shareLogs(rows) {
  const json = JSON.stringify({ app: 'shopping-for-strangers', kind: 'orders', version: APP_VERSION, exported: Date.now(), orders: rows }, null, 1);
  const base = 'orders-' + new Date().toISOString().slice(0, 10);
  for (const [ext, type] of [['json', 'application/json'], ['txt', 'text/plain']]) {
    const file = new File([json], `${base}.${ext}`, { type });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: 'Past orders' }); return; }
      catch (e) { if (e && e.name === 'AbortError') return; }
    }
  }
  downloadBlob(new Blob([json], { type: 'application/json' }), `${base}.json`);
  flash('Saved to your downloads');
}

// The floor you can push a cart on: a grid of small cells, clear of shelves and walls by about a cart's half width.
let walkGrid = null;
// A thin straight line (1 to 3 pixels) with open floor on both sides that runs on for a long way is the edge of a
// screenshot, such as the divider under the Walmart app's header, left where shots were stitched. It isn't a wall.
// Returns a byte per pixel with bit 4 set on a level line and bit 8 on an upright one.
const SEAM_MIN = 150;
function findSeams(d, W, H) {
  const N = W * H, lum = new Uint8Array(N), mark = new Uint8Array(N), run = new Uint8Array(W), len = new Uint32Array(W);
  for (let i = 0, p = 0; i < N; i++, p += 4) lum[i] = (d[p] + d[p + 1] + d[p + 2]) / 3;
  const line = v => v >= 150 && v < 240, open = v => v >= 240;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {                 // down each column: a thin band crossing it is part of a level line
      const i = y * W + x, v = lum[i];
      if (line(v)) { if (run[x] < 9) run[x]++; continue; }
      const r = run[x]; run[x] = 0;
      if (r && r <= 3 && open(v) && y > r && open(lum[i - (r + 1) * W])) for (let k = 1; k <= r; k++) mark[i - k * W] |= 1;
    }
    for (let x = 0, r = 0; x < W; x++) {          // along the row: a thin band crossing it is part of an upright line
      const i = y * W + x, v = lum[i];
      if (line(v)) { r++; continue; }
      if (r && r <= 3 && open(v) && x > r && open(lum[i - r - 1])) for (let k = 1; k <= r; k++) mark[i - k] |= 2;
      r = 0;
    }
  }
  // Keep bands that line up for SEAM_MIN pixels or more. The line carries on unbroken over shelves and labels, so
  // measure it along the whole unbroken stretch of non-floor pixels, and want most of the open-floor part of it marked.
  // A thin line turning off one of its ends makes it the side of an outlined box or room, which is drawn on purpose.
  const keep = (n, k) => n >= SEAM_MIN && k >= Math.max(0.6 * SEAM_MIN, 0.3 * n);
  const corner = (bit, at, lo, hi, other, otherMax) => {   // at(t, s): pixel t along the line, s across it
    for (const [c0, c1] of [[lo, Math.min(hi, lo + 4)], [Math.max(lo, hi - 4), hi]]) for (let c = c0; c < c1; c++) {
      let k = 0;
      for (let s = 4; s <= 20; s++) { if (other - s >= 0 && mark[at(c, other - s)] & bit) k++; if (other + s < otherMax && mark[at(c, other + s)] & bit) k++; }
      if (k >= 10) return true;
    }
    return false;
  };
  for (let y = 0; y < H; y++) for (let x = 0; x < W;) {
    const row = y * W;
    if (open(lum[row + x])) { x++; continue; }
    let e = x, k = 0; while (e < W && !open(lum[row + e])) { if (mark[row + e] & 1) k++; e++; }
    if (keep(e - x, k) && !corner(2, (t, s) => s * W + t, x, e, y, H)) for (let j = x; j < e; j++) if (mark[row + j] & 1) mark[row + j] |= 4;
    x = e;
  }
  const hits = new Uint32Array(W);
  for (let y = 0; y <= H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    if (y < H && !open(lum[i])) { len[x]++; if (mark[i] & 2) hits[x]++; continue; }
    if (keep(len[x], hits[x]) && !corner(1, (t, s) => t * W + s, y - len[x], y, x, W)) for (let k = y - len[x]; k < y; k++) if (mark[k * W + x] & 2) mark[k * W + x] |= 8;
    len[x] = 0; hits[x] = 0;
  }
  return mark;
}
function getWalkGrid() {
  if (walkGrid && walkGrid.src === state.map.src) return walkGrid;
  isShelf(0, 0);
  const { d, w: W, h: H } = mapPix, C = 5, gw = Math.floor(W / C), gh = Math.floor(H / C), N = gw * gh, area = C * C;
  const sams = isSams(), solid = new Uint16Array(N), white = new Uint16Array(N), ink = new Uint16Array(N), floor = sams ? new Uint16Array(N) : null;
  for (let y = 0; y < gh * C; y++) {
    const gy = (y / C) | 0;
    for (let x = 0; x < gw * C; x++) {
      const p = (y * W + x) * 4, v = (d[p] + d[p + 1] + d[p + 2]) / 3, i = gy * gw + ((x / C) | 0);
      if (v >= 252) white[i]++; else if (v >= 150 && v < 238) solid[i]++; else if (v < 150) ink[i]++;
      else if (sams && d[p + 2] - d[p] >= 15) floor[i]++;            // Sam's Club's light blue floor
    }
  }
  const outside = new Uint8Array(N), q = [];
  const seed = i => { if (!outside[i] && white[i] >= area * 0.7) { outside[i] = 1; q.push(i); } };
  for (let x = 0; x < gw; x++) { seed(x); seed((gh - 1) * gw + x); }
  for (let y = 0; y < gh; y++) { seed(y * gw); seed(y * gw + gw - 1); }
  for (let t = 0; t < q.length; t++) {
    const i = q[t], x = i % gw;
    if (x > 0) seed(i - 1); if (x < gw - 1) seed(i + 1); if (i >= gw) seed(i - gw); if (i < N - gw) seed(i + gw);
  }
  // shelves, fixtures and walls block a cell; the soft edges of label text don't.
  // A Sam's Club map has a light blue floor and white shelves, so there white blocks too.
  const blocked = new Uint8Array(N);
  for (let i = 0; i < N; i++) blocked[i] = outside[i] || (sams && white[i] >= area * 0.35) || (solid[i] >= area * 0.35 && ink[i] < 3) ? 1 : 0;
  if (sams) samsLettering(blocked, ink, floor, gw, gh, area);
  const R = 2, rowMax = new Uint8Array(N), near = new Uint8Array(N);
  for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) { let m = 0; for (let k = Math.max(0, x - R); k <= Math.min(gw - 1, x + R) && !m; k++) m = blocked[y * gw + k]; rowMax[y * gw + x] = m; }
  for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) { let m = 0; for (let k = Math.max(0, y - R); k <= Math.min(gh - 1, y + R) && !m; k++) m = rowMax[k * gw + x]; near[y * gw + x] = m; }
  // keep the biggest connected stretch of floor
  const comp = new Int32Array(N), sizes = [0];
  for (let s = 0; s < N; s++) {
    if (near[s] || comp[s]) continue;
    const id = sizes.length, st = [s]; comp[s] = id; let n = 0;
    while (st.length) {
      const i = st.pop(), x = i % gw; n++;
      for (const j of [x > 0 ? i - 1 : -1, x < gw - 1 ? i + 1 : -1, i - gw, i + gw]) if (j >= 0 && j < N && !near[j] && !comp[j]) { comp[j] = id; st.push(j); }
    }
    sizes.push(n);
  }
  let main = 1; for (let k = 2; k < sizes.length; k++) if (sizes[k] > sizes[main]) main = k;
  const ok = new Uint8Array(N); for (let i = 0; i < N; i++) ok[i] = comp[i] === main ? 1 : 0;
  walkGrid = { src: state.map.src, C, gw, gh, ok, outside, blocked };
  return walkGrid;
}
// Sam's Club prints department names in big bold letters with a white outline, often across an aisle. The outline
// is as white as a shelf, so it would read as one. Around bold letters, a cell is floor when floor shows within two
// cells of it (between and inside the letters); letters printed over a shelf have no floor near them and stay shelf.
function samsLettering(blocked, ink, floor, gw, gh, area) {
  const N = gw * gh, bold = new Uint8Array(N);
  for (let i = 0; i < N; i++) bold[i] = ink[i] >= area * 0.72 ? 1 : 0;
  const spread = (src, R) => {                   // every cell within R cells of a marked one
    const row = new Uint8Array(N), out = new Uint8Array(N);
    for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) { let m = 0; for (let k = Math.max(0, x - R); k <= Math.min(gw - 1, x + R) && !m; k++) m = src[y * gw + k]; row[y * gw + x] = m; }
    for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) { let m = 0; for (let k = Math.max(0, y - R); k <= Math.min(gh - 1, y + R) && !m; k++) m = row[k * gw + x]; out[y * gw + x] = m; }
    return out;
  };
  const zone = spread(bold, 3), hasFloor = new Uint8Array(N);
  for (let i = 0; i < N; i++) hasFloor[i] = floor[i] >= 3 ? 1 : 0;
  const floorNear = spread(hasFloor, 2);
  for (let i = 0; i < N; i++) if (zone[i]) blocked[i] = floorNear[i] ? 0 : 1;
}
function snapCell(G, x, y) {                      // nearest walkable cell to a map point
  const cx = Math.min(G.gw - 1, Math.max(0, Math.floor(x / G.C))), cy = Math.min(G.gh - 1, Math.max(0, Math.floor(y / G.C)));
  for (let r = 0; r < 120; r++) {
    let best = -1, bd = 1e9;
    for (let yy = cy - r; yy <= cy + r; yy++) for (let xx = cx - r; xx <= cx + r; xx++) {
      if (Math.max(Math.abs(yy - cy), Math.abs(xx - cx)) !== r || xx < 0 || yy < 0 || xx >= G.gw || yy >= G.gh) continue;
      const i = yy * G.gw + xx; if (!G.ok[i]) continue;
      const dd = (yy - cy) ** 2 + (xx - cx) ** 2; if (dd < bd) { bd = dd; best = i; }
    }
    if (best >= 0) return best;
  }
  return -1;
}
// Walking distances from one cell to a set of cells (8 directions, no cutting corners past shelves).
let heapBuf = null;                               // one heap kept between runs: a route can take dozens of them
function walkFrom(G, src, targets) {
  const { gw, gh, ok, C } = G, N = gw * gh, dist = new Float64Array(N).fill(Infinity);
  const left = new Set(targets); let remaining = left.size;
  if (!heapBuf || heapBuf.k.length < N * 8 + 8) heapBuf = { k: new Int32Array(N * 8 + 8), v: new Float64Array(N * 8 + 8) };
  const hk = heapBuf.k, hv = heapBuf.v; let hn = 0;   // room for every way into every cell
  const push = (i, v) => { let k = hn++; while (k > 0) { const p = (k - 1) >> 1; if (hv[p] <= v) break; hk[k] = hk[p]; hv[k] = hv[p]; k = p; } hk[k] = i; hv[k] = v; };
  const pop = () => { const top = hk[0], v = hv[--hn], i = hk[hn]; let k = 0; for (;;) { let c = 2 * k + 1; if (c >= hn) break; if (c + 1 < hn && hv[c + 1] < hv[c]) c++; if (hv[c] >= v) break; hk[k] = hk[c]; hv[k] = hv[c]; k = c; } hk[k] = i; hv[k] = v; return top; };
  dist[src] = 0; push(src, 0);
  const D2 = Math.SQRT2 * C;
  while (hn && remaining) {
    const dv = hv[0], i = pop();
    if (dv > dist[i]) continue;
    if (left.has(i)) { left.delete(i); remaining--; }
    const x = i % gw, y = (i - x) / gw;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      if (!dx && !dy) continue;
      const nx = x + dx, ny = y + dy; if (nx < 0 || ny < 0 || nx >= gw || ny >= gh) continue;
      const j = ny * gw + nx; if (!ok[j]) continue;
      if (dx && dy && (!ok[y * gw + nx] || !ok[ny * gw + x])) continue;
      const nd = dv + (dx && dy ? D2 : C);
      if (nd < dist[j]) { dist[j] = nd; push(j, nd); }
    }
  }
  return dist;
}
function walkPath(G, a, b) {                     // the cells of a shortest walk from a to b, for drawing
  // full-precision costs: with rounded ones a step can look like an improvement forever
  const { gw, gh, ok, C } = G, N = gw * gh, g = new Float64Array(N).fill(Infinity), from = new Int32Array(N).fill(-1);
  const bx = b % gw, by = (b - bx) / gw, hcost = i => { const x = i % gw, y = (i - x) / gw, dx = Math.abs(x - bx), dy = Math.abs(y - by); return C * (Math.max(dx, dy) + (Math.SQRT2 - 1) * Math.min(dx, dy)); };
  const open = [[hcost(a), a, 0]]; g[a] = 0;
  const pushO = (f, i, gi) => { let k = open.length; open.push([f, i, gi]); while (k > 0) { const p = (k - 1) >> 1; if (open[p][0] <= f) break; [open[p], open[k]] = [open[k], open[p]]; k = p; } };
  const popO = () => { const top = open[0], last = open.pop(); if (open.length) { open[0] = last; let k = 0; for (;;) { let c = 2 * k + 1; if (c >= open.length) break; if (c + 1 < open.length && open[c + 1][0] < open[c][0]) c++; if (open[c][0] >= open[k][0]) break; [open[c], open[k]] = [open[k], open[c]]; k = c; } } return top; };
  while (open.length) {
    const [, i, gi] = popO();
    if (gi > g[i]) continue;                         // an older, longer way to this cell
    if (i === b) break;
    const x = i % gw, y = (i - x) / gw;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      if (!dx && !dy) continue;
      const nx = x + dx, ny = y + dy; if (nx < 0 || ny < 0 || nx >= gw || ny >= gh) continue;
      const j = ny * gw + nx; if (!ok[j]) continue;
      if (dx && dy && (!ok[y * gw + nx] || !ok[ny * gw + x])) continue;
      const nd = g[i] + (dx && dy ? Math.SQRT2 * C : C);
      if (nd < g[j] - 1e-9) { g[j] = nd; from[j] = i; pushO(nd + hcost(j), j, nd); }
    }
  }
  const out = []; for (let i = b; i >= 0; i = from[i]) { out.push([(i % gw + 0.5) * C, (Math.floor(i / gw) + 0.5) * C]); if (i === a) break; }
  return out.reverse();
}

// Sam's Club: every aisle's section labels, by aisle, in section order, and aisles marked by hand (a code with no section)
function samsLabels() {
  const by = {}, marked = {};
  for (const r of state.marks.codes) {
    if (SAMS_RE.test(r.c)) (by[aisleOf(r.c)] = by[aisleOf(r.c)] || []).push({ k: secOf(r.c), x: r.x, y: r.y });
    else marked[r.c] = { x: r.x, y: r.y };
  }
  for (const list of Object.values(by)) list.sort((a, b) => a.k - b.k);
  return { by, marked };
}
// A section's label where it was read; between the two read labels either side of it; past the end of what was
// read, on along the row from two labels a section apart there (up to three sections), or else at the nearest label.
// Its stop is the floor right beside that point, which is the side of the row its section faces.
function samsSpot(L, code, sec) {
  const list = L.by[code] || [];
  if (!list.length) return L.marked[code] ? { pt: [L.marked[code].x, L.marked[code].y], how: '' } : {};
  const exact = list.find(r => r.k === sec);
  if (exact) return { pt: [exact.x, exact.y], how: '' };
  const lo = list.filter(r => r.k < sec), hi = list.filter(r => r.k > sec), a = lo[lo.length - 1], b = hi[0];
  if (a && b) { const t = (sec - a.k) / (b.k - a.k); return { pt: [a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t], how: '' }; }
  const end = a || b, dir = a ? -1 : 1, prev = list.find(r => r.k === end.k + dir), far = Math.abs(sec - end.k);
  if (prev && far <= 3) return { pt: [end.x + (end.x - prev.x) * far, end.y + (end.y - prev.y) * far], how: '' };
  return { pt: [end.x, end.y], how: far <= 1 ? '' : `${code}-${sec}'s label wasn't read, so it's at ${code}-${end.k}, the nearest one that was` };
}
// Produce tables and pallets (AP, AC by default): which side or end an item is on follows no rule you can count on, so
// each table is one place, worked from whichever side the walk reaches first. Sections can switch a kind back.
const TABLE_KINDS = ['AP', 'AC'];
function isTable(p) {
  if (!p || isSams()) return false;
  const t = state.marks.tables || {};
  return p in t ? !!t[p] : TABLE_KINDS.includes(p);
}
// A table's outline (its middle, long direction, length and width, for drawing) and spots to stand at all round it:
// the floor right beside it, about 6 feet apart, reached without crossing another fixture
function tableInfo(r) {
  const G = getWalkGrid(), key = r.map(v => Math.round(v)).join(',');
  if (!G.tables) G.tables = new Map();
  if (G.tables.has(key)) return G.tables.get(key);
  isShelf(0, 0);
  const { d, w: W, h: Hm } = mapPix, x0 = Math.max(0, Math.floor(r[0])), y0 = Math.max(0, Math.floor(r[1])), x1 = Math.min(W, Math.ceil(r[2])), y1 = Math.min(Hm, Math.ceil(r[3]));
  const bw = Math.max(0, x1 - x0), bh = Math.max(0, y1 - y0), on = new Uint8Array(bw * bh), lab = new Int32Array(bw * bh);
  for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
    const p = ((y0 + y) * W + x0 + x) * 4, v = (d[p] + d[p + 1] + d[p + 2]) / 3;
    if (v >= 205 && v <= 236 && Math.max(d[p], d[p + 1], d[p + 2]) - Math.min(d[p], d[p + 1], d[p + 2]) < 12) on[y * bw + x] = 1;
  }
  let top = 0, topN = 0, id = 0;                  // the biggest piece of shelf inside its box is the table
  for (let s0 = 0; s0 < on.length; s0++) {
    if (!on[s0] || lab[s0]) continue;
    const st = [s0]; lab[s0] = ++id; let n = 0;
    while (st.length) { const i = st.pop(), x = i % bw; n++; for (const j of [x > 0 ? i - 1 : -1, x < bw - 1 ? i + 1 : -1, i - bw, i + bw]) if (j >= 0 && j < on.length && on[j] && !lab[j]) { lab[j] = id; st.push(j); } }
    if (n > topN) { topN = n; top = id; }
  }
  let c = [(r[0] + r[2]) / 2, (r[1] + r[3]) / 2], u = [1, 0], len = r[2] - r[0], wid = r[3] - r[1];
  const { C, gw, gh, ok, blocked } = G, under = new Set();
  if (topN >= 20) {
    let sx = 0, sy = 0;
    for (let i = 0; i < lab.length; i++) if (lab[i] === top) { const x = x0 + i % bw, y = y0 + Math.floor(i / bw); sx += x; sy += y; under.add(Math.floor(y / C) * gw + Math.floor(x / C)); }
    c = [sx / topN, sy / topN];
    let xx = 0, yy = 0, xy = 0;
    for (let i = 0; i < lab.length; i++) if (lab[i] === top) { const dx = x0 + i % bw - c[0], dy = y0 + Math.floor(i / bw) - c[1]; xx += dx * dx; yy += dy * dy; xy += dx * dy; }
    const a = 0.5 * Math.atan2(2 * xy, xx - yy); u = [Math.cos(a), Math.sin(a)];
    let lo = Infinity, hi = -Infinity, lo2 = Infinity, hi2 = -Infinity;
    for (let i = 0; i < lab.length; i++) if (lab[i] === top) { const dx = x0 + i % bw - c[0], dy = y0 + Math.floor(i / bw) - c[1], p1 = dx * u[0] + dy * u[1], p2 = -dx * u[1] + dy * u[0]; if (p1 < lo) lo = p1; if (p1 > hi) hi = p1; if (p2 < lo2) lo2 = p2; if (p2 > hi2) hi2 = p2; }
    c = [c[0] + u[0] * (lo + hi) / 2 - u[1] * (lo2 + hi2) / 2, c[1] + u[1] * (lo + hi) / 2 + u[0] * (lo2 + hi2) / 2]; len = hi - lo; wid = hi2 - lo2;
  }
  // outward from the table a cell at a time (8 ways), through open floor only, up to 6 cells (30 map pixels)
  const far = new Map([...under].map(i => [i, 0])), q = [...under];
  for (let t = 0; t < q.length; t++) {
    const i = q[t], k = far.get(i); if (k >= 6) continue;
    const x = i % gw, y = (i - x) / gw;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const nx = x + dx, ny = y + dy, j = ny * gw + nx;
      if ((!dx && !dy) || nx < 0 || ny < 0 || nx >= gw || ny >= gh || far.has(j) || blocked[j]) continue;
      far.set(j, k + 1); q.push(j);
    }
  }
  const floor = [...far].filter(([i]) => ok[i]), dmin = Math.min(...floor.map(f => f[1])), band = floor.filter(f => f[1] <= dmin + 1).map(f => f[0]).sort((a, b) => a - b);
  const gap = Math.max(4, 6 * pxPerFoot() / C), xy2 = i => [i % gw, Math.floor(i / gw)], spots = [];
  if (band.length) {
    const near = new Float64Array(band.length).fill(Infinity);
    for (let next = band[0]; next >= 0 && spots.length < 16;) {     // each new spot as far as can be from those already taken
      spots.push(next); const [ax, ay] = xy2(next); let bi = -1, bd = gap;
      band.forEach((b, k) => { const [bx, by] = xy2(b); near[k] = Math.min(near[k], Math.hypot(bx - ax, by - ay)); if (near[k] >= bd) { bd = near[k]; bi = k; } });
      next = bi >= 0 ? band[bi] : -1;
    }
  }
  const out = { c, u, len, wid, spots };
  G.tables.set(key, out);
  return out;
}
// Where to stand for each item: beside the right face of its shelf, at its section.
function placeItems(items) {
  const m = state.marks, G = getWalkGrid(), sams = isSams(), labels = sams ? samsLabels() : null;
  const byCode = new Map(), blockOf = new Map();
  for (const b of m.blocks) for (const c of b.codes) { blockOf.set(c, b); if (b.shelves && b.shelves[c]) byCode.set(c, b.shelves[c]); }
  const pitch = shelfPitch(), secPx = sectionPx(), askMin = ASK_LEN * pitch;
  const maxSec = {}, maxDisp = {}, dispSec = {};
  const keyOf = (code, p, n) => n % 2 === 0 && byCode.has(code) ? code : p + (n % 2 ? n : n - 1);
  for (const it of items) { const c = fixCode(it.code), p = pre(c), n = num(c); if (isNaN(n)) continue; const sh = keyOf(c, p, n); if (it.sec < 100 && !it.check) maxSec[sh] = Math.max(maxSec[sh] || 0, it.sec); maxDisp[p] = Math.max(maxDisp[p] || 0, n); if (it.sec >= 1 && it.sec < 100 && !it.check) dispSec[c] = Math.max(dispSec[c] || 0, it.sec); }
  const strips = Object.fromEntries(zoneStrips(pitch).map(z => [z.code, z]));
  const out = [];
  for (const it of items) {
    const code = fixCode(it.code), p = pre(code), n = num(code), learned = validCode(code) && m.fixes && m.fixes[code + '|' + it.sec];
    let pt = null, how = '', why = '', geo = null, table = null;      // geo: the shelf or strip it's on, which end is section 1 and how wide a section is (for the glimpse)
    if (!code && it.guess) { pt = it.guess; how = 'your best guess: Spark has no location for it'; }
    else if (learned) { pt = learned; how = 'where you found it before'; }
    else if (!code || !p) why = 'No aisle';
    else if (!validCode(code)) why = 'Check this aisle: part of it was unclear';
    else if (!sams && n % 2 === 0 && (m.backs || {})[code] === 'own' && !byCode.has(code)) why = `${code} isn't on the map yet`;
    else if (sams) { const r = samsSpot(labels, code, it.sec); if (r.pt) { pt = r.pt; how = r.how; } else why = `${code} isn't on this map`; }
    else {
      const shelfCode = keyOf(code, p, n), r = byCode.get(shelfCode), b = blockOf.get(shelfCode), own = shelfCode === code && n % 2 === 0;
      if (r && isTable(p)) {                  // a produce table or pallet: anywhere round it, the route picks the side
        const t = tableInfo(r);
        pt = t.c; table = shelfCode;
        geo = { r, table: { c: t.c, u: t.u, len: t.len, wid: t.wid } };
      } else if (r && b && (b.axis === 'h' || b.axis === 'v' || b.start)) {
        const H = b.axis === 'h' || (b.axis !== 'v' && (b.start === 'left' || b.start === 'right')), short = groupLen(b) < askMin;
        // odd faces the shelf below it in number, even the one above; with no neighbour, the side with more floor
        const other = n % 2 ? [p + (n - 2), -1, p + (n + 2), 1] : [p + (n + 1), -1, p + (n - 3), 1];
        let side = 0;
        for (let k = 0; k < 4 && !side && !own; k += 2) {      // an even aisle on its own shelf: just the side with floor
          const o = byCode.get(other[k]); if (!o) continue;
          const toward = H ? Math.sign((o[1] + o[3]) - (r[1] + r[3])) : Math.sign((o[0] + o[2]) - (r[0] + r[2]));
          side = toward * (other[k + 1] === -1 ? 1 : -1);
        }
        if (!side) {                           // the side with more walkable floor right beside it
          const probe = s => { let k = 0; for (let t = 6; t <= 40; t += 6) { const [x, y] = H ? [(r[0] + r[2]) / 2, s < 0 ? r[1] - t : r[3] + t] : [s < 0 ? r[0] - t : r[2] + t, (r[1] + r[3]) / 2]; const i = Math.floor(y / G.C) * G.gw + Math.floor(x / G.C); if (G.ok[i]) k++; } return k; };
          side = probe(1) >= probe(-1) ? 1 : -1;
        }
        // sections: counted, or estimated from the map, raised by what orders have shown; this order can stretch it too,
        // unless its number is far past what the aisle should hold (then that item goes to the far end instead)
        const len = H ? r[2] - r[0] : r[3] - r[1], known = secCountFor(shelfCode, b, len), om = maxSec[shelfCode] || 0;
        const cnt = Math.max(known, om <= SEC_JUMP * known ? om : 0), w = len / cnt, sec = Math.min(it.sec, cnt);
        const st = b.start || (H ? 'right' : 'bottom');
        geo = { r, H, start: st, set: !!b.start, w, from: 0, cnt };
        let t;                                // distance along the shelf from its left/top end
        if (it.sec >= 100) t = st === 'right' || st === 'bottom' ? len + 12 : -12;    // end caps
        else if (!b.start && short) t = len / 2;                                      // a small fixture: its middle is close enough
        else t = st === 'right' || st === 'bottom' ? len - (sec - 0.5) * w : (sec - 0.5) * w;
        if (!b.start && !short) how = 'section 1 end not set';
        if (it.sec < 100 && it.sec > cnt) how = n % 2 === 0 && !own
          ? `section ${it.sec} doesn't fit on the back of ${shelfCode} (about ${cnt} sections). If ${code} is its own shelf, like a wall, tap More, then Mark where ${code} is`
          : `section ${it.sec} is past the ${cnt} this aisle should have, so it's at the far end`;
        const off = 14;
        pt = H ? [r[0] + t, side < 0 ? r[1] - off : r[3] + off] : [side < 0 ? r[0] - off : r[2] + off, r[1] + t];
      } else if (r) {                         // a small box or display: anywhere beside it
        let box = r;
        const secs = new Set(items.filter(x => { const c = fixCode(x.code); return pre(c) === p && validCode(c) && (num(c) % 2 ? num(c) : num(c) - 1) === (n % 2 ? n : n - 1) && x.sec < 100; }).map(x => x.sec));
        if (secs.size > 1) how = `its shelf isn't measured, so every section is at its label. In Maps, under Codes, tap ${shelfCode} and use Draw its shelf to fix that`;
        if (n % 2 === 0) { const nx = byCode.get(p + (n + 1)); if (nx) box = [Math.min(r[0], nx[0]), Math.min(r[1], nx[1]), Math.max(r[2], nx[2]), Math.max(r[3], nx[3])]; }
        pt = [(box[0] + box[2]) / 2, (box[1] + box[3]) / 2];
      } else if (zoneKey(code)) {                                 // a pallet or display area you painted
        // A display painted on its own (GR2 by the coolers) has its area to itself; on an older map others share their kind's (GR)
        const zk = zoneKey(code), own = zk !== p, line = m.lines[zk];
        const zs = strips[zk], zst = m.zoneStart && m.zoneStart[zk];
        // Displays in a row run in number order from the end you set, each as many sections long as orders have shown
        // (learned over past orders, raised by this one), about 4 feet a section, squeezed if that overruns the area
        const counts = displayCounts(p, dispSec), cntOf = k => counts(own ? n : k), sec = it.sec >= 1 && it.sec < 100 ? Math.min(it.sec, cntOf(n)) : 1;
        if (line && line.length) {
          const k = Math.min(line.length - 1, Math.max(0, n - 1)), a = line[k], b2 = line[k + 1];
          pt = b2 && n <= line.length ? [a[0] + (b2[0] - a[0]) * (sec - 0.5) / cntOf(n), a[1] + (b2[1] - a[1]) * (sec - 0.5) / cntOf(n)] : a;
          how = n > line.length ? 'past the end of its number line' : '';
        }
        else if (zs && zst && !isNaN(n)) {
          const cz = m.zones.cell, H = zst === 'left' || zst === 'right', cells = [...m.zones.cells[zk]].map(k => k.split(',').map(Number)).map(([i, j]) => [(i + 0.5) * cz, (j + 0.5) * cz]);
          // Painted as one strip or as separate spots (a few squares by each cooler): the sections run over the painted
          // squares only, from the section 1 end, spot after spot, and the gaps between spots don't count
          const path = zonePath(zk, zst, H), L = path.len;
          const last = own ? 1 : Math.max(n, maxDisp[p] || 0, ...Object.keys((m.secSeen || {})).filter(k => pre(k) === p).map(num).filter(x => !isNaN(x)));
          const elsewhere = k => !own && m.zones.cells[p + k] && m.zones.cells[p + k].size;     // painted on its own: not in this row
          let before = 0, total = 0;
          for (let k = 1; k <= last; k++) { if (elsewhere(k)) continue; total += cntOf(k); if (k < (own ? 1 : n)) before += cntOf(k); }
          const w = Math.min(secPx, L / Math.max(total, 1)), t = Math.min(L - w / 2, (before + sec - 0.5) * w);
          geo = { r: zs.r, H, start: zst, set: true, w, from: before, cnt: cntOf(n), area: zk, ...(path.segs.length > 1 ? { path, plen: L } : {}) };
          pt = pathAt(path, t);
        }
        else {
          const cells = [...m.zones.cells[zk]].map(k => k.split(',').map(Number)), cz = m.zones.cell;
          const cx = cells.reduce((s, c) => s + c[0], 0) / cells.length, cy = cells.reduce((s, c) => s + c[1], 0) / cells.length;
          const mid = cells.reduce((b, c) => (c[0] - cx) ** 2 + (c[1] - cy) ** 2 < (b[0] - cx) ** 2 + (b[1] - cy) ** 2 ? c : b);   // a painted square, not a gap between spots
          pt = [(mid[0] + 0.5) * cz, (mid[1] + 0.5) * cz];
          how = zs ? `middle of its area: in Maps, Sections, say which end of ${zk} is section 1 to place it by section` : 'middle of its area: draw a number line in Displays to place it exactly';
          geo = { r: [Math.min(...cells.map(c => c[0])) * cz, Math.min(...cells.map(c => c[1])) * cz, (Math.max(...cells.map(c => c[0])) + 1) * cz, (Math.max(...cells.map(c => c[1])) + 1) * cz], area: zk };
        }
      } else {
        const lab = codeOf(shelfCode) || codeOf(code);
        if (lab) pt = [lab.x, lab.y];
        else why = isDisplayKind(p) ? `${code} isn't painted yet. In Maps, Displays, pick ${code} and paint where it stands` : `${code} isn't on this map`;
      }
    }
    const cell = pt ? snapCell(G, pt[0], pt[1]) : -1;
    if (pt && cell < 0) why = 'No floor near it';
    out.push({ it, code, x: pt && pt[0], y: pt && pt[1], cell: why ? -1 : cell, how, why, geo, ...(table ? { table } : {}) });
  }
  return out;
}

// Shortest walk through every stop from a start to an end. rank says which stops must come before which:
// every rank-0 stop, then every rank-1 stop, and so on (do-first, the rest, cold items, do-last). after, if given, is
// one stop that has to come after some others: the scale, after every item that gets weighed there. dir, if given, is
// one stop walked one way only (the produce stretch: in at its first stop, out at its last), so D is lopsided there.
// Exact for small orders; otherwise many restarts of 2-opt and or-opt moves that keep the ranks in order.
function bestOrder(D, n, s, e, rank, after, dir = -1) {
  const rk = rank && rank.length === n ? rank : new Array(n).fill(0), d = (a, b) => D[a][b];
  // turning seq[i..j] round also turns round the steps inside it; only those next to dir change length
  const flip = (seq, i, j) => {
    if (dir < 0) return 0;
    const q = seq.indexOf(dir); let c = 0;
    if (q < 0) return 0;
    if (q - 1 >= i && q <= j) c += d(seq[q], seq[q - 1]) - d(seq[q - 1], seq[q]);
    if (q >= i && q + 1 <= j) c += d(seq[q + 1], seq[q]) - d(seq[q], seq[q + 1]);
    return c;
  };
  const cost = seq => { let c = d(s, seq[0]) + d(seq[seq.length - 1], e); for (let i = 1; i < seq.length; i++) c += d(seq[i - 1], seq[i]); return c; };
  const inOrder = seq => { for (let i = 1; i < seq.length; i++) if (rk[seq[i]] < rk[seq[i - 1]]) return false; return true; };
  const A = after && after.needs.length ? after : null, need = new Uint8Array(n);
  if (A) for (const j of A.needs) need[j] = 1;
  const valid = seq => { if (!A) return true; let seen = false; for (const x of seq) { if (x === A.k) seen = true; else if (need[x] && seen) return false; } return true; };
  const repair = seq => { if (valid(seq)) return seq; const i = seq.indexOf(A.k); seq.splice(i, 1); let last = -1; seq.forEach((x, j) => { if (need[x]) last = j; }); seq.splice(last + 1, 0, A.k); return seq; };
  if (n === 1) return { seq: [0], cost: cost([0]) };
  if (n <= 12) {
    const F = 1 << n, best = new Float64Array(F * n).fill(Infinity), par = new Int8Array(F * n).fill(-1), low = new Int8Array(F);
    const needMask = A ? A.needs.reduce((mk, j) => mk | 1 << j, 0) : 0, ready = (mk, k) => !A || k !== A.k || (mk & needMask) === needMask;
    for (let mk = 0; mk < F; mk++) { let l = 99; for (let k = 0; k < n; k++) if (!(mk >> k & 1) && rk[k] < l) l = rk[k]; low[mk] = l; }
    for (let j = 0; j < n; j++) if (rk[j] === low[0] && ready(0, j)) best[(1 << j) * n + j] = d(s, j);
    for (let mk = 1; mk < F; mk++) for (let j = 0; j < n; j++) {
      const v = best[mk * n + j]; if (!(mk >> j & 1) || v === Infinity) continue;
      for (let k = 0; k < n; k++) { if (mk >> k & 1 || rk[k] !== low[mk] || !ready(mk, k)) continue; const m2 = mk | 1 << k, c = v + d(j, k); if (c < best[m2 * n + k]) { best[m2 * n + k] = c; par[m2 * n + k] = j; } }
    }
    let j = 0, bc = Infinity; for (let k = 0; k < n; k++) { const c = best[(F - 1) * n + k] + d(k, e); if (c < bc) { bc = c; j = k; } }
    const seq = []; let mk = F - 1; while (j >= 0) { seq.push(j); const pj = par[mk * n + j]; mk ^= 1 << j; j = pj; }
    return { seq: seq.reverse(), cost: bc };
  }
  let seed = 12345; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const improve = seq => {
    for (let changed = true; changed;) {
      changed = false;
      const P = i => i < 0 ? s : i >= n ? e : seq[i];
      for (let i = 0; i < n - 1; i++) for (let j = i + 1; j < n; j++) {      // reverse seq[i..j], inside one rank
        if (rk[seq[i]] !== rk[seq[j]]) continue;
        if (A) { const at = seq.indexOf(A.k); if (at >= i && at <= j && seq.slice(i, j + 1).some(x => need[x])) continue; }   // would put the scale before an item
        const delta = d(P(i - 1), P(j)) + d(P(i), P(j + 1)) - d(P(i - 1), P(i)) - d(P(j), P(j + 1)) + flip(seq, i, j);
        if (delta < -1e-6) { seq.splice(i, j - i + 1, ...seq.slice(i, j + 1).reverse()); changed = true; }
      }
      for (let L = 1; L <= 3; L++) for (let i = 0; i + L <= n; i++) {          // move seq[i..i+L-1] elsewhere, either way round
        const r0 = rk[seq[i]];
        let same = true; for (let t = 1; t < L; t++) if (rk[seq[i + t]] !== r0) same = false;
        if (!same) continue;
        const a = P(i - 1), b = P(i + L), f = seq[i], l = seq[i + L - 1];
        const gain = d(a, f) + d(l, b) - d(a, b);                               // taking the piece out
        const rest = [...seq.slice(0, i), ...seq.slice(i + L)], R = k => k < 0 ? s : k >= rest.length ? e : rest[k];
        const touch = A && seq.slice(i, i + L).some(x => x === A.k || need[x]), piece = seq.slice(i, i + L);
        let bestD = -1e-6, bestK = -1, bestRev = false; const inner = L > 1 ? flip(seq, i, i + L - 1) : 0;
        for (let k = 0; k <= rest.length; k++) {                                 // put it back between R(k-1) and R(k)
          const x = R(k - 1), y = R(k);
          if ((k > 0 && rk[x] > r0) || (k < rest.length && rk[y] < r0)) continue;
          const base = d(x, y);
          for (const rev of [false, true]) {
            if (k === i && !rev) continue;
            if (touch && !valid([...rest.slice(0, k), ...(rev ? [...piece].reverse() : piece), ...rest.slice(k)])) continue;
            const add = rev ? d(x, l) + d(f, y) - base + inner : d(x, f) + d(l, y) - base;
            if (add - gain < bestD) { bestD = add - gain; bestK = k; bestRev = rev; }
          }
        }
        if (bestK >= 0) { const sg = seq.slice(i, i + L); if (bestRev) sg.reverse(); seq.splice(0, n, ...rest.slice(0, bestK), ...sg, ...rest.slice(bestK)); changed = true; }
      }
    }
    return seq;
  };
  const ranks = [...new Set(rk)].sort((a, b) => a - b);
  let best = null;
  for (let r = 0; r < 24; r++) {
    let seq = [];
    if (r === 0) {                           // nearest neighbour from the start, a rank at a time
      let cur = s;
      for (const R of ranks) { const left = new Set([...Array(n).keys()].filter(k => rk[k] === R)); while (left.size) { let bj = -1, bd = Infinity; for (const k of left) if (d(cur, k) < bd) { bd = d(cur, k); bj = k; } seq.push(bj); left.delete(bj); cur = bj; } }
    } else for (const R of ranks) { const g = [...Array(n).keys()].filter(k => rk[k] === R); for (let i = g.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [g[i], g[j]] = [g[j], g[i]]; } seq.push(...g); }
    if (A) repair(seq);
    improve(seq);
    const c = cost(seq);
    if (!best || c < best.cost - 1e-6) best = { seq: [...seq], cost: c };
  }
  return best;
}
const sideNames = (pts, word) => {
  const order = pts.map((p, i) => [p[0], i]).sort((a, b) => a[0] - b[0]).map(a => a[1]), names = [];
  const tags = pts.length === 1 ? [''] : pts.length === 2 ? ['Left ', 'Right '] : pts.length === 3 ? ['Left ', 'Middle ', 'Right '] : null;
  order.forEach((i, k) => { names[i] = tags ? tags[k] + word : `${word} ${k + 1}`; });
  return names.map(t => t.charAt(0).toUpperCase() + t.slice(1));
};
// ---------- cart space ----------
// A rough size for each item, from its Spark name and qty: a size in the name (fl oz, gallon, oz, lb, count) turned into
// liters by how much room that kind of product takes a gram; else a typical size for the kind; else a default. Rough is
// enough: it only has to rank a batch's orders (child seat, hand basket, cart) and spot what goes under the cart.
const VOL_FIX = [[/(\d)\s*[0O]z\b/gi, '$1 oz'], [/(\d)\s+02\b/g, '$1 oz'], [/(\d+\.\d)02\b/g, '$1 oz'], [/\bF[Il1|]\.?\s*[O0]z\b/gi, 'fl oz'],
  [/(\d)\s*(?:[Il1|]b|lIb)s?\b/gi, '$1 lb'], [/\b1b\b/gi, '1 lb']];        // OCR slips: "13.7 0z", "14 02", "12 FI Oz", "1b"
// milliliters of cart one gram takes, packaging and air included: the first that fits wins
const VOL_DENSITY = [[/\bmix\b|pancake|muffin & quick bread/, 2.5, 'baking mix'], [/baking chips|chocolate chips|morsels/, 3, 'baking chips'],
  [/chips|crisps|puffs|popcorn|pretzel/, 9, 'chips'], [/cereal|granola/, 9, 'cereal'], [/egg noodle/, 7, 'egg noodles'],
  [/cracker|flatbread/, 6, 'crackers'], [/bread|buns|bagel|loaf|tortillas/, 6, 'bread'], [/whipped|topping/, 2.4, 'whipped topping'],
  [/snack cake|cookies|muffin(?! &| mix)|donut/, 4, 'bakery'], [/fries|fried potatoes|tots/, 3, 'frozen fries'],
  [s => /frozen/.test(s) && /peas|corn\b(?! dog)|vegetables|veggies|broccoli|green beans/.test(s), 1.8, 'frozen vegetables'],
  [/corn dog|frozen|ice cream|shrimp/, 2.4, 'frozen'], [/rice/, 2.5, 'rice'], [/almonds|pistachio|nuts|peanuts|cashew|walnut|pecan/, 2.4, 'nuts'],
  [/candy|chocolate|gummy|gummies|lollipop|caramel|truffle|treat pack|cocoa/, 3, 'candy'], [/cheese|brie|gouda|cheddar|mozzarella/, 1.5, 'cheese'],
  [/butter/, 1.4, 'butter'], [/gravy|sauce|salsa|ketchup|dressing|syrup/, 1.3, 'sauce'], [/ground beef|chub|sausage roll/, 1.2, 'ground meat'],
  [/beef|chicken|pork|sausage|bacon|\bham\b|turkey|steak|roast/, 1.8, 'meat'],
  [/clamshell|container|strawberr|blueberr|blackberr|raspberr|grapes|tomatoes/, 2.8, 'berries'],
  [/potatoes|onions|oranges|mandarin|apples|carrots|lemons|limes|\bbag\b/, 2, 'produce bag'],
  [/\bcan\b|\bjar\b|bottle|condensed|evaporated|\boil\b|milk|cream|juice|soda|water|kefir|yogurt|\btub\b|hominy|soup|beans/, 1.3, 'can, jar or bottle']];
const VOL_EACH = { watermelon: 9, cantaloupe: 3, pineapple: 3.5, cauliflower: 2.5, cabbage: 2.5, lettuce: 2, celery: 1.5, broccoli: 1.2,
  cucumber: 0.4, zucchini: 0.4, mango: 0.4, avocado: 0.25, banana: 0.3, potato: 0.35, pepper: 0.35, orange: 0.3, peach: 0.3, apple: 0.35,
  onion: 0.3, tomato: 0.2, lemon: 0.15, lime: 0.1, kiwi: 0.1, jalapeno: 0.05 };      // liters for one sold by the each, longest names first
const VOL_COUNT = [[/eggs/, 0.12], [/cups/, 0.06], [/cutlery|plastic (?:forks|spoons|knives)|forks|knives/, 0.012], [/sticks/, 0.004], [/bags/, 0.004],
  [/balls/, 0.05], [/candy canes|lollipop/, 0.03], [/pouches|packets/, 0.03], [/rolls/, 1], [/diapers/, 0.15], [/wipes/, 0.01]];   // liters each
const VOL_TYPICAL = [[/spiral|bone-in.*ham/, 4.5, 'spiral ham'], [/energy drink|soda|\bdrink\b/, 0.4, 'drink'], [/lego|building toy|\btoy/, 2.5, 'toy'],
  [/canister|storage/, 4, 'storage container'], [/bow|sticker|ornament|ribbon/, 1.5, 'gift trim'], [/file\b|nail|tweezer/, 0.15, 'small tool'],
  [/cream cheese/, 0.35, 'cream cheese'], [/deli|sliced/, 0.6, 'deli pack'], [/cocoa/, 0.6, 'cocoa'], [/snack cakes|family pack/, 1.8, 'snack cakes'],
  [/sausage/, 0.6, 'sausage'], [/chocolate|candy/, 0.3, 'candy'], [/cheese/, 0.35, 'cheese']];   // no size in the name (cut off, or never there)
const qtyOf = it => Math.max(1, Math.round(+it.qty || 1));
function spaceOf(name, qty = 1) {                 // liters for qty of an item, and how that was worked out
  let s = String(name || '');
  for (const [a, b] of VOL_FIX) s = s.replace(a, b);
  const low = s.toLowerCase(), q = Math.max(1, qty), n = x => parseFloat(x);
  if (/\beach\b|\bbulk\b/.test(low) && !/\d\s*(oz|lb)/.test(low)) {
    const k = Object.keys(VOL_EACH).find(x => low.includes(x));
    if (k) return { L: VOL_EACH[k] * q, how: `${q} ${k}${q > 1 ? 's' : ''}` };
  }
  // "16.9 fl oz, 24 count" or "12 fl oz, 12 pack" is a case of 24 or 12; a size in fl oz is always one bottle or can
  const pack = /(\d+)\s*(?:pack|pk|count|ct)\b/.exec(low);
  let m = /(\d+(?:\.\d+)?)\s*fl\.?\s*oz/.exec(low);
  if (m) { const k = pack ? Math.max(1, +pack[1]) : 1; return { L: n(m[1]) * 29.57 * k * 1.15 / 1000 * q, how: `${m[1]} fl oz${k > 1 ? ' × ' + k : ''}` }; }
  if (/half gallon/.test(low)) return { L: 2.3 * q, how: 'half gallon' };
  if (/\bgallon\b/.test(low)) return { L: 4.7 * q, how: 'gallon jug' };
  m = /(\d+(?:\.\d+)?)\s*cups?\b/.exec(low);
  if (m && /canister|container|storage/.test(low)) return { L: n(m[1]) * 0.237 * 1.15 * q, how: `holds ${m[1]} cups` };
  let g = null, how = '';
  m = /(\d+(?:\.\d+)?)(?:\s*-\s*(\d+(?:\.\d+)?))?\s*lbs?\b/.exec(low);
  if (m) { const lb = m[2] ? (n(m[1]) + n(m[2])) / 2 : n(m[1]); g = lb * 453.6; how = `${+lb.toFixed(2)} lb`; }
  else if ((m = /(\d+(?:\.\d+)?)\s*(?:oz|ounce)s?\b/.exec(low)) && !/cups/.test(low)) { g = n(m[1]) * 28.35; how = `${m[1]} oz`; }
  if (g != null) {
    const d = VOL_DENSITY.find(([t]) => typeof t === 'function' ? t(low) : t.test(low));
    return d ? { L: g * d[1] / 1000 * q, how: `${how} of ${d[2]}` } : { L: g * 2.5 / 1000 * q, how };
  }
  m = /(\d+)\s*(?:count|ct|pouches|rolls|pack|pk)\b/.exec(low);
  if (m) { const c = VOL_COUNT.find(([t]) => t.test(low)); if (c) return { L: +m[1] * c[1] * q, how: `${m[1]} count` }; }
  const t = VOL_TYPICAL.find(([x]) => x.test(low));
  return t ? { L: t[1] * q, how: `no size, a typical ${t[2]}` } : { L: q, how: 'no size, guessed' };
}
// under the cart: a case of water, litter, a 20 lb bag, anything as big as half a hand basket; or your call, remembered for that product
function underOf(it) {
  if (typeof it.under === 'boolean') return it.under;
  const w = (settings.underNames || {})[nameKey(it.name)];
  if (typeof w === 'boolean') return w;
  const low = String(it.name || '').toLowerCase(), lb = /(\d+(?:\.\d+)?)\s*lbs?\b/.exec(low), sp = spaceOf(it.name, 1);
  return sp.L >= 12 || (!!lb && +lb[1] >= 15) || /case of|24 pack|32 pack|35 pack|litter|dog food|cat food.*\d+\s*lb|water.*\d+\s*pack/.test(low);
}
function setUnder(it, v) {
  it.under = v; const k = nameKey(it.name);
  if (!k) return;
  const w = { ...(settings.underNames || {}) }; delete w[k]; w[k] = v;
  const ks = Object.keys(w); for (const x of ks.slice(0, Math.max(0, ks.length - 400))) delete w[x];
  settings.underNames = w; saveSettings();
}
// A batch's orders by size, smallest first, with where each goes: two or three orders take the child seat, a hand basket
// and the cart in that order; two about the same size take seat and basket, and cart. A hand basket holds about 24 L.
const SEAT_L = 20, BASKET_L = 24;
function cartPlan() {
  const o = state.order, letters = [...new Set(o.items.map(it => it.letter).filter(Boolean))], by = new Map(), under = [];
  for (const it of o.items) {
    const key = it.letter || (letters.length === 1 ? letters[0] : ''), sp = spaceOf(it.name, qtyOf(it)), big = underOf(it);
    const g = by.get(key) || by.set(key, { letter: key, liters: 0, inCart: 0, lines: 0, units: 0 }).get(key);
    g.liters += sp.L; g.lines++; g.units += qtyOf(it);
    if (big) under.push({ it, letter: key }); else g.inCart += sp.L;
  }
  const orders = [...by.values()].filter(g => g.letter).sort((a, b) => a.inCart - b.inCart), k = orders.length;
  const put = (g, spot, tag, warn) => Object.assign(g, { spot, tag, warn: warn || '' });
  // the smaller of two takes the seat, with a basket if it won't fit; too big for both, the two split the cart
  if (k === 2) {
    const [s, l] = orders;
    if (s.inCart <= SEAT_L) { put(s, 'Child seat', 'seat'); put(l, 'Cart', 'cart'); }
    else if (s.inCart <= SEAT_L + BASKET_L) { put(s, 'Child seat and a hand basket', 'seat + basket'); put(l, 'Cart', 'cart'); }
    else { put(s, 'Front half of the cart', 'cart front'); put(l, 'Back half of the cart', 'cart back'); }
  } else if (k >= 3) {
    put(orders[0], 'Child seat', 'seat', orders[0].inCart > SEAT_L ? 'may not fit' : '');
    if (orders[1].inCart <= 2 * BASKET_L) put(orders[1], 'Hand basket', 'basket', orders[1].inCart > BASKET_L ? 'may need a second basket' : '');
    else put(orders[1], 'Cart, shared', 'cart, shared');
    orders.slice(2).forEach(g => put(g, k > 3 || orders[1].tag !== 'basket' ? 'Cart, shared' : 'Cart', k > 3 || orders[1].tag !== 'basket' ? 'cart, shared' : 'cart'));
  } else orders.forEach(g => put(g, 'Cart', 'cart'));
  return { orders, under, loose: letters.length >= 2 ? by.get('') || null : null, total: [...by.values()].reduce((a, g) => a + g.liters, 0) };
}
// Where an item goes as you pick it up, from the cart plan: under the cart, or its order's spot when a batch has two or
// more orders. One plan per render of the bar or the stops (cartSpots), looked up by item (spotOf).
const SPOT_SHORT = { seat: 'Seat', 'seat + basket': 'Seat + basket', basket: 'Basket', cart: 'Cart', 'cart, shared': 'Cart', 'cart front': 'Cart front', 'cart back': 'Cart back' };
function cartSpots() {
  const m = new Map();
  if (settings.cartPlan === false || !state.order.items.length) return m;
  const p = cartPlan(), letter = new Map(p.orders.map(g => [g.letter, g]));
  for (const it of state.order.items) {
    if (p.under.some(u => u.it === it)) { m.set(it.id, { short: 'Under cart', kind: 'under' }); continue; }
    const g = p.orders.length >= 2 && letter.get(it.letter);
    if (g && g.tag) m.set(it.id, { short: SPOT_SHORT[g.tag] || g.tag, kind: g.tag.split(/[ ,+]/)[0] });
  }
  return m;
}
// the order letter with its spot in one chip ("A Seat", "C Under cart"), so it fits the sliver next to the item's name
const orderChip = (spots, it) => {
  const s = spots.get(it.id);
  if (!it.letter && !s) return null;
  return el('span', { cls: `letter ${it.letter || 'none'}${s ? ' spotted' : ''}`, title: `${it.letter ? 'Order ' + it.letter : 'This item'}${s ? (s.kind === 'under' ? ': under the cart' : ': ' + s.short.toLowerCase()) : ''}` },
    it.letter ? el('b', { text: it.letter }) : null, s ? el('span', { cls: 'sp', text: s.short }) : null);
};
const litersTxt = L => L < 10 ? L.toFixed(1) : String(Math.round(L));
function cartCard(r) {                            // where each order of a batch goes, and what goes under the cart
  const o = state.order;
  if (settings.cartPlan === false || !o.items.length) return null;
  const p = cartPlan();
  if (p.orders.length < 2 && !p.under.length) return null;
  const basket = L => L / BASKET_L < 0.15 ? 'a little' : `${(L / BASKET_L).toFixed(1).replace(/\.0$/, '')} basket${L / BASKET_L >= 1.05 ? 's' : ''}`;
  const body = [p.orders.length >= 2 ? el('ul', { cls: 'cartlist' }, ...p.orders.map(g => el('li', {}, el('span', { cls: 'letter ' + g.letter, text: g.letter }),
      el('span', {}, el('b', { text: g.spot }), el('span', { cls: 'note', text: ` about ${litersTxt(g.inCart)} L (${basket(g.inCart)}), ${g.lines} item${g.lines === 1 ? '' : 's'}${g.units > g.lines ? `, ${g.units} qty` : ''}${g.warn ? ', ' + g.warn : ''}` }))))) : null,
    p.loose ? el('p', { cls: 'note bad', text: `${p.loose.lines} item${p.loose.lines === 1 ? ' has' : 's have'} no order letter, so ${p.loose.lines === 1 ? "it isn't" : "they aren't"} counted. Set the letter in the item list.` }) : null,
    p.under.length ? el('p', { cls: 'under' }, el('b', { text: 'Under the cart: ' }), ...p.under.flatMap(({ it, letter }, i) => [i ? ', ' : '', letter ? el('span', { cls: 'letter ' + letter, text: letter }) : null, ` ${(it.name || 'item').split(',')[0].slice(0, 40)}`])) : null,
    el('p', { cls: 'note', text: 'Sizes are guesses from the names. Tap Big in the item list to put an item under the cart, or to take it off; it is remembered for that product.' })];
  if (!r) return el('div', { cls: 'card cartplan' }, el('h3', { text: 'Cart plan' }), ...body);
  const short = p.orders.length >= 2 ? p.orders.map(g => `${g.letter} ${g.tag}`).join(', ') : `${p.under.length} under the cart`;
  // open until the first item is checked off, unless you open or close it yourself (opening it fires a toggle too, so only a change counts)
  const auto = !Object.keys(o.done || {}).length && !Object.keys(o.picked || {}).length, open = o.cartOpen != null ? o.cartOpen : auto;
  return el('details', { cls: 'cartplan', open: open ? true : undefined, on: { toggle: e => { if (e.target.open !== open) o.cartOpen = e.target.open; } } }, el('summary', { text: `Cart plan: ${short}` }), ...body);
}
// ---------- weighing produce together ----------
// Items priced by the pound get weighed. With Weigh produce together on (Settings), Got it puts one in the cart to weigh
// later, and the route plans one trip to the scale after the last of them: there each one is weighed and checked off.
// With no scale marked on the map, that stop is right where the last one is picked up.
const nameKey = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
function weighOf(it) {
  if (typeof it.weigh === 'boolean') return it.weigh;
  const k = nameKey(it.name), w = (settings.weighNames || {})[k];
  if (typeof w === 'boolean') return w;
  // per pound, and not meat or deli (those come weighed). Two customers' bananas are the same product: if the reader
  // caught "/lb" under one of them, both get weighed. Spark tags a lot of produce Perishable (zucchini, grapes, berries),
  // so Cold only rules an item out away from produce: on the tables or the A1 wall, or named Fresh with no aisle.
  const lb = it.perLb || (!!k && state.order.items.some(x => x.perLb && nameKey(x.name) === k));
  return lb && (!it.cold || produceLike(it));
}
const MEATY = /\b(beef|pork|chicken|turkey|steaks?|roast|ham|sausages?|bacon|salmon|tilapia|cod|fish|shrimp|seafood|deli|lamb|ribs?|chops?|brisket|ground)\b/i;
function produceLike(it) {
  const code = fixCode(it.code || '');
  if (code) return !isSams() && /^(AP\d+|A1)$/.test(code);
  return /^fresh\s/i.test(it.name || '') && !MEATY.test(it.name || '');
}
const weighs = it => !!settings.weighTogether && weighOf(it);
function setWeigh(it, v) {                        // your choice for an item, remembered for that product in later orders
  it.weigh = v; const k = nameKey(it.name);
  if (!k) return;
  const w = { ...(settings.weighNames || {}) }; delete w[k]; w[k] = v;
  const ks = Object.keys(w); for (const x of ks.slice(0, Math.max(0, ks.length - 400))) delete w[x];
  settings.weighNames = w; saveSettings();
}
const picked = it => !!(state.order.picked || {})[it.id] && !state.order.done[it.id];
function setWeighTogether(v) {                    // turned off mid-order: what's in the cart to weigh counts as got
  settings.weighTogether = v; saveSettings();
  const o = state.order;
  if (!v) for (const [id, t] of Object.entries(o.picked || {})) if (!o.done[id]) o.done[id] = t;
}
const toWeigh = () => state.order.items.filter(it => weighs(it) && picked(it));            // in the cart, not weighed yet
const inCart = (st, p) => st.kind !== 'scale' && weighs(p.it) && !!(state.order.picked || {})[p.it.id];
const stopKey = st => (st.kind === 'scale' ? 'scale:' : '') + st.items.map(p => p.it.id).join('+');
const stopDone = st => st.items.every(p => state.order.done[p.it.id] || inCart(st, p));
const stopWhere = st => st.kind === 'scale' ? st.label : !st.items[0].code ? 'Your best guess (no location)' : st.items[0].code + (st.items.every(p => p.it.sec === st.items[0].it.sec) ? ` · section ${st.items[0].it.sec}` : '');
function stopRank(st) {
  const o = state.order, pins = st.items.map(p => o.pins[p.it.id]);
  if (pins.includes('first')) return 0;
  if (pins.includes('last')) return 3;
  if (o.cold && st.items.some(p => p.it.cold)) return 2;
  return 1;
}
// Re-plan after a change: from the last stop checked off if the shop has started, otherwise from the start
function reroute() {
  const o = state.order, r = o.result;
  if (r && r.stops.some(stopDone)) { const last = [...r.stops].reverse().find(stopDone); return findRoute({ from: { x: last.x, y: last.y } }); }
  return findRoute();
}
async function findRoute({ from = null } = {}) {
  const o = state.order, m = state.marks;
  if (!m.doors.length) { o.note = 'This map needs a door to start from. Mark doors in Maps, under Doors.'; renderPanel(); return; }
  const prev = o.result;
  o.busy = 'Measuring the floor'; o.note = ''; o.result = null; renderPanel(); await tick();
  try {
    const G = getWalkGrid();
    learnSections(o.items);
    const placed = placeItems(o.items);
    if (!from && !prev) {                     // reopened mid-shop with no route: carry on from the item checked off last
      const last = Object.entries(o.done).filter(([, v]) => v > 1e12).sort((a, b) => b[1] - a[1])[0];
      const p = last && placed.find(q => q.it.id === last[0] && q.cell >= 0);
      if (p) from = { x: p.x, y: p.y, name: 'your last stop' };
    }
    const keep = from && prev ? prev.stops.filter(stopDone) : [];
    const keptIds = new Set(keep.flatMap(st => st.items.map(p => p.it.id)));
    const stops = [];
    for (const p of placed) {                 // items a step or two apart are one stop, and so are the items on one table
      if (p.cell < 0 || keptIds.has(p.it.id) || (from && (o.done[p.it.id] || (weighs(p.it) && (o.picked || {})[p.it.id])))) continue;
      const pin = o.pins[p.it.id] || '', samePin = x => (o.pins[x.items[0].it.id] || '') === pin;   // an item saved for the end gets a stop of its own
      const st = p.table ? stops.find(x => x.table === p.table && samePin(x)) : stops.find(x => !x.table && Math.abs(x.x - p.x) <= 20 && Math.abs(x.y - p.y) <= 20 && samePin(x));
      if (st) st.items.push(p);
      else { const sp = p.table ? tableInfo(p.geo.r).spots : []; stops.push({ x: p.x, y: p.y, cell: p.cell, items: [p], ...(p.table ? { table: p.table } : {}), ...(sp.length ? { cands: sp } : {}) }); }
    }
    // weighing produce together: one trip to the scale, after every stop with an item still to pick up for weighing.
    // With no scale marked, they're weighed right where the last one is picked up: that stop is added once the order is set.
    const wNow = placed.filter(p => weighs(p.it) && !o.done[p.it.id] && p.cell >= 0), scales = isSams() ? [] : m.scales || [];
    const needs = wNow.length ? stops.map((x, i) => x.items.some(p => weighs(p.it) && !o.done[p.it.id] && !(o.picked || {})[p.it.id]) ? i : -1).filter(i => i >= 0) : [];
    let scaleAt = -1;
    if (wNow.length && scales.length) {
      const at = [...new Set(scales.map(q => snapCell(G, q[0], q[1])).filter(c => c >= 0))];
      if (at.length) { scaleAt = stops.length; stops.push({ kind: 'scale', label: 'Scale', items: wNow, x: (at[0] % G.gw + 0.5) * G.C, y: (Math.floor(at[0] / G.gw) + 0.5) * G.C, cell: at[0], ...(at.length > 1 ? { cands: at } : {}) }); }
    }
    if (!stops.length && !keep.length) { o.busy = ''; o.note = 'None of the items could be placed on this map.'; renderPanel(); return; }
    const doorNames = sideNames(m.doors, 'door'), doorEnd = k => ({ pt: m.doors[k], name: 'the ' + doorNames[k].toLowerCase(), kind: 'door', k });
    let starts, ends;
    if (from) starts = [{ pt: [from.x, from.y], name: from.name || 'where you are', kind: 'here' }];
    else if (/^door:\d+$/.test(o.start) && m.doors[+o.start.slice(5)]) starts = [doorEnd(+o.start.slice(5))];
    else starts = m.doors.map((p, k) => doorEnd(k));
    // the walk ends at a door: back out the one you came in (checkout is on the way), another you pick, or the nearest one from where you are
    // planning the rest mid-shop still heads back to the door you came in, unless any door will do
    const entered = prev && prev.startDoor >= 0 ? prev.startDoor : o.cameIn >= 0 ? o.cameIn : -1;
    const cameIn = from && entered >= 0 && m.doors[entered] && o.end !== 'any' ? entered : -1;
    if (/^door:\d+$/.test(o.end) && m.doors[+o.end.slice(5)]) ends = [doorEnd(+o.end.slice(5))];
    else if (cameIn >= 0) ends = [doorEnd(cameIn)];
    else if (from || o.end === 'any') ends = m.doors.map((p, k) => doorEnd(k));   // any door: whichever makes the walk shortest
    else ends = [{ pt: null, name: '', kind: 'back' }];
    // the self-checkouts open when you'll get there: the walk goes last stop, an open checkout, then the door
    const when = checkoutTime(), openK = usesChecks() ? openChecks(when) : [];
    const checks = openK.map(k => { const r0 = m.checkouts[k]; return { k, pt: [(r0[0] + r0[2]) / 2, (r0[1] + r0[3]) / 2] }; });
    const n = stops.length, S0 = n, E0 = S0 + starts.length, realEnds = ends.filter(x => x.pt), X0 = E0 + realEnds.length, C0 = X0;
    // the spots each place can be reached at: one for most, several round a table (the route picks one of those)
    const spotsOf = [...stops.map(x => x.cands || [x.cell]), ...[...starts, ...realEnds, ...checks].map(x => [snapCell(G, x.pt[0], x.pt[1])])];
    const flat = [], idx = spotsOf.map(cs => cs.map(c => flat.push(c) - 1)), K = flat.length, all = flat.filter(c => c >= 0);
    const M = flat.map(() => new Float64Array(K).fill(Infinity)), multi = spotsOf.map((cs, i) => cs.length > 1 ? i : -1).filter(i => i >= 0);
    let run = 0;
    for (let i = 0; i < spotsOf.length; i++) {
      // from a single spot, everywhere; from each spot round a table, just the spots round the other tables
      const others = idx[i].length > 1 ? multi.filter(j => j !== i).flatMap(j => idx[j]) : null;
      for (const a of idx[i]) {
        o.busy = `Measuring walking distances (${++run} of ${K})`; renderBusy(); if (run % 3 === 1) await tick();
        M[a][a] = 0;
        if (flat[a] < 0 || (others && !others.length)) continue;
        const dist = walkFrom(G, flat[a], others ? others.map(b => flat[b]) : all);
        for (const b of others || flat.keys()) if (flat[b] >= 0) M[a][b] = dist[flat[b]];
      }
    }
    for (let a = 0; a < K; a++) for (let b = 0; b < a; b++) { const v = Math.min(M[a][b], M[b][a]); M[a][b] = M[b][a] = v; }
    const allow = idx.map(x => x.slice()), cellOf = i => flat[allow[i][0]];
    const mkD = () => allow.map(A => Float64Array.from(allow, B => { let v = Infinity; for (const a of A) for (const b of B) if (M[a][b] < v) v = M[a][b]; return v; }));
    let D = mkD();
    // the cheapest spot at each table for a given order of places (start, stops, checkout, door)
    const viterbi = chain => {
      let prev = idx[chain[0]].map(a => ({ a, c: 0, back: null }));
      for (let k = 1; k < chain.length; k++) prev = idx[chain[k]].map(b => { let bp = prev[0], bc = Infinity; for (const q of prev) { const v = q.c + M[q.a][b]; if (v < bc) { bc = v; bp = q; } } return { a: b, c: bc, back: bp }; });
      const end = prev.reduce((x, y) => y.c < x.c ? y : x), pick = [];
      for (let q = end; q; q = q.back) pick.push(q.a);
      return { cost: end.c, pick: pick.reverse() };
    };
    o.busy = 'Finding the shortest order'; renderBusy(); await tick();
    const exitOf = () => ({ cost: 0, door: -1 });   // every end is a door now, so there is no walk after it
    const rank = stops.map(stopRank), after = null;    // the scale isn't planned with the rest: it goes in after (withScale)
    const ranked = rank.some(r => r !== rank[0]);
    const usable = checks.map((c, j) => C0 + j).filter(ci => cellOf(ci) >= 0);
    // Produce in order (Settings): the produce tables (AP) by number, AP1, AP2, AP3..., then the produce wall (A1), as one
    // stretch of the walk with nothing else in between (the weighing can break into it, right after the last item to weigh). The route still picks where the
    // stretch goes and which way round A1 is shorter. Items saved for the end or done first stay out of it.
    const apNo = st => { const m2 = /^AP(\d+)$/.exec(st.table || '') || /^AP(\d+)$/.exec(st.items.map(p => p.it.code).filter(c => /^AP\d+$/.test(c || '')).sort((a, b) => a.slice(2) - b.slice(2))[0] || ''); return m2 ? +m2[1] : 999; };
    const minSec = st => Math.min(...st.items.map(p => +p.it.sec || 0));
    const produce = settings.produceLoop && !isSams() ? stops.map((st, i) => i).filter(i => stops[i].kind !== 'scale' && rank[i] !== 0 && rank[i] !== 3 && stops[i].items.every(p => /^(AP\d+|A1)$/.test(p.it.code || ''))) : [];
    const loopAp = produce.filter(i => stops[i].items.some(p => /^AP/.test(p.it.code))).sort((a, b) => apNo(stops[a]) - apNo(stops[b]) || minSec(stops[a]) - minSec(stops[b]));
    const loopA1 = produce.filter(i => !loopAp.includes(i)).sort((a, b) => minSec(stops[a]) - minSec(stops[b]));
    const loop = loopAp.length && loopAp.length + loopA1.length >= 2 ? [...loopAp, ...loopA1] : null;
    const loopNow = () => {                        // A1 either way round, whichever is shorter from the last table
      if (!loopA1.length) return loopAp;
      const back = [...loopA1].reverse(), len = a1 => a1.reduce((c, x, k) => c + D[k ? a1[k - 1] : loopAp[loopAp.length - 1]][x], 0);
      return [...loopAp, ...(len(back) < len(loopA1) ? back : loopA1)];
    };
    // The best plan for some of the stops (K): from each start in sis, or from a stop already reached (fromStop),
    // through a checkout if any, out an allowed door. With every stop and the usual starts it uses D as it is.
    const nonStop = Array.from({ length: D.length - n }, (_, j) => n + j);
    const plan = (rk, K, sis, fromStop) => {
      // the produce stretch is one place in the plan (-1 below): in at its first stop, out at its last
      const blk = loop && loop.every(i => K.includes(i)) ? loopNow() : null, first = blk && blk[0], last = blk && blk[blk.length - 1];
      const K2 = blk ? [...K.filter(i => !blk.includes(i)), -1] : K, m = K2.length, whole = !blk && m === n && fromStop == null;
      const nodes = whole ? null : [...K2, ...(fromStop != null ? [fromStop] : []), ...nonStop];
      const dd = (a, b) => a === -1 ? (b === -1 ? 0 : D[last][b]) : b === -1 ? D[a][first] : D[a][b];
      const Dm = whole ? D : nodes.map(a => Float64Array.from(nodes, b => dd(a, b)));
      const inner = blk ? blk.slice(1).reduce((c, x, k) => c + D[blk[k]][x], 0) : 0, dir = blk ? m - 1 : -1;
      const to = whole ? (i => i) : (i => nodes.indexOf(blk && blk.includes(i) ? -1 : i)), back = whole ? (i => [i]) : (i => nodes[i] === -1 ? blk : [nodes[i]]);
      const A = after && K.includes(after.k) ? { k: to(after.k), needs: [...new Set(after.needs.filter(j => K.includes(j)).map(to))] } : null;
      const rkm = rk ? K2.map(i => i === -1 ? Math.min(...blk.map(x => rk[x])) : rk[i]) : null;
      const order = (a, b) => { const r = bestOrder(Dm, m, a, b, rkm, A, dir); return { ...r, cost: r.cost + inner, seq: r.seq.flatMap(back) }; };
      let best = null;
      for (const si of sis) {
        const s = S0 + si, from = fromStop != null ? fromStop : s;
        if (usable.length) {                           // through a checkout: plan to it, then the shortest way out to an allowed door
          for (const ci of usable) {
            const r = order(to(from), to(ci)), seq = r.seq;
            for (let k = 0; k < ends.length; k++) {
              const end = ends[k], ei = end.pt ? E0 + realEnds.indexOf(end) : (starts[si].kind === 'door' ? s : null);
              if (ei == null) continue;
              const total = r.cost + D[ci][ei];
              if (!best || total < best.total) best = { ...r, seq, total, si, ei, k, ci, exit: { cost: D[ci][ei], door: -1 }, chain: [from, ...seq, ci, ei] };
            }
          }
          continue;
        }
        for (let k = 0; k < ends.length; k++) {
          const end = ends[k], ei = end.pt ? E0 + realEnds.indexOf(end) : null, e = ei == null ? s : ei;
          const r = order(to(from), to(e)), seq = r.seq, ex = ei == null ? { cost: 0, door: -1 } : exitOf(si, ei), total = r.cost + ex.cost;
          if (!best || total < best.total) best = { ...r, seq, total, si, ei, k, exit: ex, chain: [from, ...seq, e] };
        }
      }
      return best;
    };
    const solve = rk => {
      if (!n) return { seq: [], total: 0, si: 0, ei: null, exit: { cost: 0, door: -1 } };
      let every = [...Array(n).keys()].filter(i => i !== scaleAt);
      if (!every.length) every = [scaleAt];          // only the weighing left: plan it like any stop
      const everyStart = starts.map((_, si) => si), L = rk ? every.filter(i => rk[i] === 3) : [];
      if (!L.length || L.length === every.length) return plan(rk, every, everyStart, null);
      // Saved for the end: plan the rest as if those weren't there, then add them after it. Nothing else moves to the
      // end to ride along with them, so if one turns up sooner (or is out), the rest of the route still makes sense.
      const head = plan(rk, every.filter(i => rk[i] !== 3), everyStart, null);
      if (!head) return null;
      const s = S0 + head.si, last = head.seq[head.seq.length - 1];
      let pre = 0; [s, ...head.seq].reduce((a, b) => { pre += D[a][b]; return b; });
      const tail = plan(rk, L, [head.si], last);
      if (!tail) return null;
      return { ...tail, seq: [...head.seq, ...tail.seq], cost: pre + tail.cost, total: pre + tail.total, chain: [s, ...head.seq, ...tail.chain.slice(1)] };
    };
    // The scale right after the last item to weigh is in the cart (first, if they all are already). With several scales,
    // the one that's the smallest step out of the way from there. commit keeps that scale for the route drawn.
    const withScale = (r, commit) => {
      if (!r || scaleAt < 0 || r.seq.includes(scaleAt)) return r;
      let at = -1; r.seq.forEach((k, j) => { if (needs.includes(k)) at = j; });
      const prev = r.chain[at + 1], next = r.chain[at + 2];
      const via = a => Math.min(...allow[prev].map(q => M[q][a])) + (next == null ? 0 : Math.min(...allow[next].map(q => M[a][q])));
      let a = idx[scaleAt][0]; for (const b of idx[scaleAt]) if (via(b) < via(a)) a = b;
      const extra = via(a) - (next == null ? 0 : D[prev][next]);
      if (commit) { allow[scaleAt] = [a]; D = mkD(); }
      const seq = [...r.seq], chain = [...r.chain]; seq.splice(at + 1, 0, scaleAt); chain.splice(at + 2, 0, scaleAt);
      return { ...r, seq, chain, cost: r.cost + extra, total: r.total + extra };
    };
    let best = solve(rank);
    if (multi.length && best && n) {          // at a table, the side that suits the stops either side; then the order again with those sides
      let top = null;
      for (let round = 0; round < 4; round++) {
        const v = viterbi(best.chain);
        if (top && !(v.cost < top.total - 1e-6)) break;
        top = { ...best, total: v.cost };
        best.chain.forEach((i, k) => { if (idx[i].length > 1) allow[i] = [v.pick[k]]; });
        D = mkD(); best = solve(rank);
      }
      best = top;
      for (const i of multi) {                // stand at that spot: the stop's dot and its items' marks go there
        const c = cellOf(i), x = (c % G.gw + 0.5) * G.C, y = (Math.floor(c / G.gw) + 0.5) * G.C;
        Object.assign(stops[i], { x, y, cell: c }); if (stops[i].kind !== 'scale') for (const p of stops[i].items) { p.x = x; p.y = y; }
      }
    }
    const free0 = ranked && n > 1 ? withScale(solve(null), false) : null;
    best = withScale(best, true);
    const free = free0 || best;
    if (scaleAt >= 0) { const c = cellOf(scaleAt); Object.assign(stops[scaleAt], { x: (c % G.gw + 0.5) * G.C, y: (Math.floor(c / G.gw) + 0.5) * G.C, cell: c }); }
    // the same trip in the app's list order, for comparison
    let app = Infinity;
    if (!from && n > 1) {
      const appSeq = []; for (const p of placed) { const k = stops.findIndex(x => x.items.includes(p)); if (k >= 0 && !appSeq.includes(k)) appSeq.push(k); }
      if (scaleAt >= 0) { let last = -1; appSeq.forEach((k, j) => { if (needs.includes(k)) last = j; }); appSeq.splice(last + 1, 0, scaleAt); }   // Spark's order, weighing after the last one
      for (let si = 0; si < starts.length; si++) for (const end of ends) {
        const s = S0 + si, ei = end.pt ? E0 + realEnds.indexOf(end) : null, e = ei == null ? s : ei, last = appSeq[appSeq.length - 1];
        let mid = 0; for (let i = 1; i < appSeq.length; i++) mid += D[appSeq[i - 1]][appSeq[i]];
        const outs = usable.length ? usable.map(ci => D[last][ci] + D[ci][e]) : [D[last][e] + (ei == null ? 0 : exitOf(si, ei).cost)];
        app = Math.min(app, D[s][appSeq[0]] + mid + Math.min(...outs));
      }
    }
    o.busy = 'Drawing the route'; renderBusy(); await tick();
    let order = best.seq.map(k => stops[k]);
    if (wNow.length && scaleAt < 0) {          // no scale marked: weigh them right after the last one is in the cart
      let at = -1; best.seq.forEach((k, j) => { if (needs.includes(k)) at = j; });
      const here = at >= 0 ? stops[best.seq[at]] : from ? { x: from.x, y: from.y } : order[0] || null;
      if (here) order.splice(at + 1, 0, { kind: 'scale', label: 'Weigh them', items: wNow, x: here.x, y: here.y, cell: -1 });
    }
    const st0 = starts[best.si], en0 = ends[best.k] || ends[0], en = en0.kind === 'back' && best.ci != null ? st0 : en0;   // through a checkout, "back" is out the door you came in
    const seqCells = [cellOf(S0 + best.si), ...best.seq.map(cellOf), ...(best.ci != null ? [cellOf(best.ci)] : []), ...(best.ei == null ? (n && st0.kind !== 'here' ? [cellOf(S0 + best.si)] : []) : [cellOf(best.ei)]), ...(best.exit.door >= 0 && best.ei != null ? [cellOf(X0 + best.exit.door)] : [])];
    const paths = [];
    for (let i = 1; i < seqCells.length; i++) if (seqCells[i - 1] >= 0 && seqCells[i] >= 0) paths.push(walkPath(G, seqCells[i - 1], seqCells[i]));
    const unreachable = best.seq.filter(k => !isFinite(D[S0 + best.si][k]));
    o.result = {
      stops: [...keep, ...order], startName: st0.name, endName: en.kind === 'back' ? (st0.kind === 'door' ? st0.name : 'a door') : en.name,
      total: best.total, free: free.total, app, paths, unplaced: placed.filter(p => p.cell < 0), unreachable: unreachable.length, from: !!from,
      startPt: st0.kind === 'here' ? null : st0.pt, endPt: en.pt || (st0.kind === 'door' ? st0.pt : null), exitPt: best.exit.door >= 0 ? m.doors[best.exit.door] : null,
      startDoor: st0.kind === 'door' ? st0.k : entered,
      checkout: best.ci != null ? checks[best.ci - C0].k : null, checkAt: usesChecks() ? when.getTime() : null, checksOpen: usesChecks() ? openK : null,
      check: { D: D.map(r => Array.from(r, v => Math.round(v * 10) / 10)), n, starts: starts.length, ends: realEnds.length, si: best.si, ei: best.ei, seq: best.seq, rank },
    };
    o.busy = ''; o.note = ''; o.open = null; o.stale = false;
    if (o.result.startDoor >= 0) o.cameIn = o.result.startDoor;
    const R = o.result, ft = pxPerFoot();
    logEvent('route', { from: from ? 'here' : 'door', stops: R.stops.length - keep.length, kept: keep.length, feet: Math.round(R.total / ft), spark: isFinite(R.app) ? Math.round(R.app / ft) : 0, best: Math.round(R.free / ft),
      start: R.startName, end: R.endName, cold: !!o.cold, ...(loop ? { produce: loop.length } : {}), ...(wNow.length ? { weigh: wNow.length, scale: scaleAt >= 0 ? 'scale' : 'in place' } : {}), opts: o.start + '/' + o.end, unplaced: R.unplaced.length, order: R.stops.map(st => st.items.map(p => p.it.id)), app: APP_VERSION, map: mapStamp(),
      ...(usesChecks() ? { checkout: R.checkout, checksOpen: R.checksOpen, checkAt: clock(R.checkAt), closedNow: o.closedChecks || [] } : {}) });
  } catch (e) { o.busy = ''; o.note = 'Could not work out a route: ' + (e && e.message || e); }
  renderPanel(); draw();
}
// "Not here?": the driver taps where they found it. The spot is saved with the map for that aisle and section.
function startFix(items, kind) { state.sel.fixIds = items.map(it => it.id); state.sel.fixKind = kind; setMode('fix'); }
// An aisle in an order that isn't on the map: tap where its label would be and it's on the map for good.
// The map labels odd numbers only, so an even aisle adds the odd shelf it's the back of.
function addAisleFrom(it) {
  const code = fixCode(it.code), p = pre(code), n = num(code);
  state.sel.addCode = isSams() || (state.marks.backs || {})[code] === 'own' ? code : p + (n % 2 ? n : n - 1); state.sel.addFor = code;
  startFix([it], 'aisle');
}
// Straight from an order: an aisle that isn't on the map yet. Drag a box over its shelf, say which end is section 1,
// and it's on the map for good, this order included. (A Sam's Club map labels sections, so there you tap the aisle.)
function quickAddAisle(it) {
  if (isSams()) { addAisleFrom(it); return; }
  const code = fixCode(it.code);
  state.sel.quick = { code };
  setMode('shelfbox', { fixCode: code });
  requestAnimationFrame(() => { fit(); window.scrollTo({ top: 0, behavior: 'smooth' }); });
}
function addCodeAt(c, pt) {
  const m = state.marks;
  pushUndo();
  if (!codeOf(c)) m.codes.push({ c, x: Math.round(pt.x * 10) / 10, y: Math.round(pt.y * 10) / 10, st: 'u' });
  m.review = m.review.filter(x => x !== c);
  try { regroup(); } catch (e) { /* placed at its label until the shelves are grouped again */ }
  scheduleSave();
  return m.blocks.find(b => b.codes.includes(c)) || null;
}
// right after adding an aisle by hand: which end is section 1, if its shelf is long enough to matter
function askEnd(b, c, after) {
  if (!b || b.start || isTable(b.prefix) || groupLen(b) < ASK_LEN * shelfPitch()) { if (after) after(); return; }
  const body = $('#dialogBody'), dlg = $('#dialog'); body.classList.remove('big');
  const ends = b.axis === 'h' ? [['left', 'Left end'], ['right', 'Right end']] : b.axis === 'v' ? [['top', 'Top end'], ['bottom', 'Bottom end']] : [['left', 'Left'], ['right', 'Right'], ['top', 'Top'], ['bottom', 'Bottom']];
  const done = v => { dlg.classList.remove('on'); if (v) { pushUndo(); b.start = v; scheduleSave(); } if (after) after(); };
  body.replaceChildren(el('h3', { text: `Which end of ${c} is section 1?` }), el('p', { text: 'As the map shows it on screen. Not sure? Skip it; you can answer it later in Maps, under Sections.' }),
    el('div', { cls: 'chips big' + (b.axis === 'h' || b.axis === 'v' ? '' : ' four') }, ...ends.map(([v, t]) => el('button', { cls: 'chip', text: t, on: { click: () => done(v) } }))),
    el('div', { cls: 'row' }, el('button', { cls: 'btn alt', text: 'Skip', on: { click: () => done(null) } })));
  dlg.classList.add('on');
}
function foundHere(pt) {
  const o = state.order, m = state.marks, its = o.items.filter(it => (state.sel.fixIds || []).includes(it.id));
  state.mode = 'pan'; cv.style.cursor = 'grab'; renderHint();
  if (!its.length) return;
  if (state.sel.fixKind === 'aisle') {
    const c = state.sel.addCode, b = addCodeAt(c, pt);
    if (!isSams() && num(c) % 2 === 0) m.backs = { ...(m.backs || {}), [c]: 'own' };      // tapped where it is: a shelf of its own
    flash(`${c} is on the map now`);
    saveOrder();
    askEnd(b, c, () => { if (o.result) reroute(); else renderPanel(); });
    return;
  }
  if (state.sel.fixKind === 'guess') {          // this order only: there's no aisle and section to remember it by
    for (const it of its) { it.guess = [Math.round(pt.x), Math.round(pt.y)]; if (it.plan === 'watch') it.watch = true; it.plan = 'guess'; }
    logEvent('plan', { what: its.map(it => it.name || 'item').join(', '), to: 'guess', at: [Math.round(pt.x), Math.round(pt.y)] });
    flash('Best guess saved. It goes on the route there.');
    saveOrder(); if (o.result) reroute(); else renderPanel();
    return;
  }
  pushUndo();
  let saved = 0;
  for (const it of its) { const code = fixCode(it.code); if (validCode(code)) { m.fixes = { ...(m.fixes || {}), [code + '|' + it.sec]: [Math.round(pt.x), Math.round(pt.y)] }; saved++; } }
  scheduleSave();
  if (state.sel.fixKind === 'found') {
    for (const it of its) o.done[it.id] = Date.now();
    logEvent('moved', { what: its.map(it => `${it.name || it.code} (${it.code} section ${it.sec})`).join(', '), at: [Math.round(pt.x), Math.round(pt.y)] });
    flash(saved ? "Saved. Next time it's routed to this spot." : 'Checked off');
    if (o.result) findRoute({ from: { x: pt.x, y: pt.y } }); else renderPanel();
  } else {
    flash(saved ? 'Placed. It goes on the route now.' : 'Placed');
    saveOrder(); if (o.result) reroute(); else renderPanel();
  }
}
// ---------- items with no location ----------
// Spark sometimes doesn't know where an item is ("Item location unavailable"), and then there's no aisle to route by.
// The driver picks where it goes: left for the end, as Spark does, or a best guess tapped on the map, which routes it
// like any other stop. Either way it can also be looked for along the way: a heads-up before the first stop, then a
// Watching for line on the bar that checks it off when it turns up, wherever that is.
const noLoc = it => !fixCode(it.code) && !it.guess;
const watchOf = it => !fixCode(it.code) && (it.watch || it.plan === 'watch');      // (2.1.7 kept it as plan 'watch')
const looseLeft = () => state.order.items.filter(it => noLoc(it) && !state.order.done[it.id]);
const watchLeft = () => state.order.items.filter(it => watchOf(it) && !state.order.done[it.id]);
const allDone = r => !!r && r.stops.every(stopDone) && !looseLeft().length && !toWeigh().length;
function setPlan(it, plan) {
  const o = state.order;
  if (plan === 'watch') { it.watch = !watchOf(it); delete it.ack; if (it.plan === 'watch') delete it.plan; logEvent('plan', { what: it.name || 'item', to: it.watch ? 'watch' : 'nowatch' }); saveOrder(); renderPanel(); return; }
  if (it.plan === 'watch') { it.watch = true; }
  it.plan = plan;
  if (plan === 'end' && it.guess) { delete it.guess; if (o.result) o.stale = true; }
  if (plan !== 'guess') logEvent('plan', { what: it.name || 'item', to: plan });      // a guess is logged with its spot
  if (plan === 'guess') { window.scrollTo({ top: 0, behavior: 'smooth' }); startFix([it], 'guess'); return; }
  saveOrder(); renderPanel();
}
function checkLoose(it, found = true) {
  const o = state.order;
  o.done[it.id] = Date.now(); state.barMenu = null;
  logEvent(found ? 'check' : 'notfound', { where: 'no location', ids: [it.id], what: it.name || '' });
  buzz(15);
  if (allDone(o.result)) { logEvent('finished'); setTimeout(celebrate, 250); }
  renderPanel(); draw();
}
// where it goes (one or the other), and looking along the way (on or off, with either)
const planChips = it => el('div', { cls: 'chips plan' },
  el('button', { cls: 'chip', 'aria-pressed': String(!it.guess), text: 'Leave for the end', on: { click: () => setPlan(it, 'end') } }),
  el('button', { cls: 'chip', 'aria-pressed': String(!!it.guess), text: it.guess ? 'Best guess: move it' : 'Best guess on the map', on: { click: () => setPlan(it, 'guess') } }),
  el('span', { cls: 'plus', 'aria-hidden': 'true', text: '+' }),
  el('button', { cls: 'chip watch', 'aria-pressed': String(watchOf(it)), text: (watchOf(it) ? '✓ ' : '') + 'Look along the way', on: { click: () => setPlan(it, 'watch') } }));
// ---------- self-checkout ----------
// A Spark order is cleared at a self-checkout register, so the walk out goes past an open one before the door. That's
// worked into the route behind the scenes: it decides which door to start from, the order of the stops and which door
// to leave by, and the line on the map goes through it, but nothing tells you which checkout to use. Walmart doesn't
// publish self-checkout hours (store managers open and close lanes, often keeping the ones for Spark and Walmart+ open
// all day), so each area is Always open or open between two times you set, checked against when you'll get there.
const toMin = t => { const mm = /^(\d{1,2}):(\d{2})$/.exec(t || ''); return mm ? +mm[1] * 60 + +mm[2] : null; };
function checkOpenAt(k, when) {
  const h = (state.marks.checkHours || [])[k] || { always: true };
  if (h.always) return true;
  const a = toMin(h.open), b = toMin(h.close), t = when.getHours() * 60 + when.getMinutes();
  if (a == null || b == null || a === b) return true;
  return a < b ? t >= a && t < b : t >= a || t < b;           // hours that run past midnight
}
const checkNames = () => sideNames(state.marks.checkouts.map(r => [(r[0] + r[2]) / 2, (r[1] + r[3]) / 2]), 'self-checkout');
// when you'll reach checkout: now, plus the items still to get at your usual pace (45 s an item until there's a record)
function checkoutTime() {
  const o = state.order, st = storeStats[state.store.id], per = st && st.per ? st.per : 45, left = o.items.filter(it => !o.done[it.id]).length;
  return new Date(Date.now() + left * per * 1000);
}
function openChecks(when) {
  const closed = state.order.closedChecks || [];
  return state.marks.checkouts.map((_, k) => k).filter(k => !closed.includes(k) && checkOpenAt(k, when));
}
const usesChecks = () => !isSams() && state.marks.checkouts.length > 0;
function markStop(st, on) {
  const o = state.order, t = Date.now(); o.picked = o.picked || {};
  for (const p of st.items) {
    if (on) { if (inCart(st, p) || o.done[p.it.id]) continue; if (st.kind !== 'scale' && weighs(p.it)) o.picked[p.it.id] = t; else o.done[p.it.id] = t; }
    else { delete o.done[p.it.id]; if (st.kind !== 'scale') delete o.picked[p.it.id]; }
  }
  logEvent(on ? (st.kind === 'scale' ? 'weigh' : 'check') : 'uncheck', { where: stopWhere(st), ids: st.items.map(p => p.it.id) });
  if (on && allDone(o.result)) { logEvent('finished'); setTimeout(celebrate, 250); }
  renderPanel(); draw();
}
function markItem(st, p, on) {
  const o = state.order, r = o.result, cart = st.kind !== 'scale' && weighs(p.it); o.picked = o.picked || {};
  if (on) { if (cart) o.picked[p.it.id] = Date.now(); else o.done[p.it.id] = Date.now(); }
  else { delete o.done[p.it.id]; if (st.kind !== 'scale') delete o.picked[p.it.id]; }
  logEvent(on ? (cart ? 'pick' : st.kind === 'scale' ? 'weigh' : 'check') : 'uncheck', { where: stopWhere(st), ids: [p.it.id] });
  if (on) buzz(15);
  if (on && allDone(r)) { logEvent('finished'); setTimeout(celebrate, 250); }
  renderPanel(); draw();
}
// Done with the order: back to the store's home, with this one kept as the last order
function finishOrder() {
  const o = state.order;
  const lastE = o.log && o.log.events[o.log.events.length - 1];
  if (allDone(o.result) && !(lastE && lastE.e === 'finished')) logEvent('finished');
  Object.assign(o, { result: null, home: true, open: null, reviewing: reviewIds().length && !o.reviewed ? true : false });
  state.barMenu = null;
  saveOrder(); renderAll(); if (o.reviewing) window.scrollTo({ top: 0 });
}
// The last item checked off: a card with how the order went, and a little confetti (none when the phone asks for less motion)
function celebrate() {
  const o = state.order, r = o.result, L = o.log;
  if (!allDone(r)) return;
  const key = L ? L.id : 'order'; if (o.partied === key) return; o.partied = key;
  buzz([40, 70, 40]);
  const f = L ? logFacts(L) : null, t0 = f ? (f.firstRoute ? f.firstRoute.t : f.first) : 0, took = t0 ? Date.now() - t0 : 0;
  const saved = isFinite(r.app) && r.app > 0 && isFinite(r.total) ? Math.round(100 * (1 - r.total / r.app)) : null, n = o.items.length;
  const tile = (big, small, cls) => el('div', cls ? { cls } : {}, el('b', { text: big }), el('span', { text: small }));
  const tiles = [tile(String(n), n === 1 ? 'item' : 'items'), took > 30000 ? tile(mins(took), 'shopping') : null, saved != null && saved > 0 ? tile(`${saved}%`, 'less walking', 'good') : null].filter(Boolean);
  const body = $('#dialogBody'), dlg = $('#dialog'); body.classList.remove('big');
  const close = () => dlg.classList.remove('on');
  const ns = 'http://www.w3.org/2000/svg', badge = document.createElementNS(ns, 'svg'), tick = document.createElementNS(ns, 'path');
  badge.setAttribute('viewBox', '0 0 24 24'); badge.setAttribute('aria-hidden', 'true'); tick.setAttribute('d', 'M5 12.5l4.5 4.5L19 7.5');
  for (const [k, v] of [['fill', 'none'], ['stroke', 'currentColor'], ['stroke-width', '2.6'], ['stroke-linecap', 'round'], ['stroke-linejoin', 'round']]) tick.setAttribute(k, v);
  badge.append(tick);
  body.replaceChildren(el('div', { cls: 'party' }, el('span', { cls: 'badge' }, badge), el('h2', { text: 'Order done' }),
    el('p', { text: `Every item is checked off. Head to ${r.endName}.${reviewIds().length ? ` The ${reviewIds().length === 1 ? 'item' : reviewIds().length + ' items'} you marked for review come${reviewIds().length === 1 ? 's' : ''} up next.` : ''}` }),
    el('div', { cls: 'sumtiles', style: `grid-template-columns:repeat(${tiles.length},minmax(0,1fr))` }, ...tiles),
    el('button', { cls: 'btn go big', text: 'Finish the order', on: { click: () => { close(); finishOrder(); } } }),
    el('button', { cls: 'btn alt', text: 'Not yet', on: { click: close } })));
  dlg.classList.add('on');
  const b = body.querySelector('.btn.go'); if (b) b.focus();
  if (window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const colors = ['#e8451e', '#ffc83d', '#8fd3ff', '#2fd08a', '#f2899f', '#b9f0a0'], box = el('div', { cls: 'confetti', 'aria-hidden': 'true' });
  for (let i = 0; i < 60; i++) box.append(el('i', { style: `--x:${Math.random() * 100}%;--c:${colors[i % colors.length]};--d:${(1.8 + Math.random() * 1.4).toFixed(2)}s;--w:${(Math.random() * 0.35).toFixed(2)}s;--dx:${Math.round((Math.random() - 0.5) * 160)}px;--r:${Math.round((Math.random() - 0.5) * 1080)}deg` }));
  document.body.append(box); setTimeout(() => box.remove(), 3600);
}
function notHere(st) {
  const groups = {};
  for (const p of st.items) (groups[p.code + '|' + p.it.sec] = groups[p.code + '|' + p.it.sec] || []).push(p.it);
  const keys = Object.keys(groups);
  if (keys.length === 1) { startFix(groups[keys[0]], 'found'); return; }
  const body = $('#dialogBody'), dlg = $('#dialog'); body.classList.remove('big');
  body.replaceChildren(el('h3', { text: 'Which one was somewhere else?' }),
    ...keys.map(k => el('button', { cls: 'btn alt wide', text: groups[k].map(it => it.name || it.code).join(', '), on: { click: () => { dlg.classList.remove('on'); startFix(groups[k], 'found'); } } })),
    el('button', { cls: 'btn alt', text: 'Cancel', on: { click: () => dlg.classList.remove('on') } }));
  dlg.classList.add('on');
}
// ---------- items to come back to ----------
// Save for the end: the item can't be picked now (it needs help, it's behind a pallet), so it becomes the last stop and the
// rest is planned again from here. Mark for review: the route goes on as it is; the item, with where the app sent you
// and why, waits for the end of the order, where the map can be fixed or a report sent.
function flagSnap(st, p) {
  const o = state.order, r = o.result, k = r ? r.stops.indexOf(st) : -1, code = fixCode(p.it.code);
  return { t: Date.now(), code, sec: p.it.sec, name: p.it.name || '', stop: k + 1, of: r ? r.stops.length : 0, at: [Math.round(p.x), Math.round(p.y)], how: p.how || '',
    area: validCode(code) && !isSams() ? (zoneKey(code) || shelfOf(code) || '') : '', checked: Object.values(o.done).filter(v => v > 1e12).length };
}
function saveForEnd(st, p) {
  const o = state.order, { t, ...snap } = flagSnap(st, p);
  o.pins[p.it.id] = 'last'; state.barMenu = null;
  logEvent('later', { what: `${p.code} section ${p.it.sec}`, ids: [p.it.id], ...snap });
  flash("Saved for the end. It's the last stop now.");
  findRoute({ from: { x: st.x, y: st.y } });
}
function markReview(st, p, on = true) {
  const o = state.order;
  o.flags = { ...(o.flags || {}) };
  if (on) { o.flags[p.it.id] = { ...flagSnap(st, p), what: '', note: '', fixed: [] }; o.reviewed = false; } else delete o.flags[p.it.id];
  state.barMenu = null;
  logEvent(on ? 'review' : 'unreview', { what: `${p.code} section ${p.it.sec}`, ids: [p.it.id] });
  if (on) flash("Marked for review. It's waiting for you when you finish.");
  renderPanel(); draw();
}
// from a stop in the list: one item, or pick which
function reviewPick(st) {
  const o = state.order, on = p => !!(o.flags || {})[p.it.id];
  if (st.items.length === 1) { markReview(st, st.items[0], !on(st.items[0])); return; }
  const body = $('#dialogBody'), dlg = $('#dialog'); body.classList.remove('big');
  body.replaceChildren(el('h3', { text: 'Which item?' }),
    ...st.items.map(p => el('button', { cls: 'btn alt wide', text: `${on(p) ? 'Unmark: ' : ''}${p.it.name || p.code} (section ${p.it.sec})`, on: { click: () => { dlg.classList.remove('on'); markReview(st, p, !on(p)); } } })),
    el('button', { cls: 'btn alt', text: 'Cancel', on: { click: () => dlg.classList.remove('on') } }));
  dlg.classList.add('on');
}
const OTHER_END = { left: 'right', right: 'left', top: 'bottom', bottom: 'top' };
// Which end is section 1, for a shelf group or a painted strip, with the end it's set to now marked
function endDialog(title, axis, now, set) {
  const body = $('#dialogBody'), dlg = $('#dialog'); body.classList.remove('big');
  const ends = axis === 'h' ? ['left', 'right'] : axis === 'v' ? ['top', 'bottom'] : ['left', 'right', 'top', 'bottom'];
  const name = v => v.charAt(0).toUpperCase() + v.slice(1) + ' end' + (v === now ? ' (now)' : '');
  body.replaceChildren(el('h3', { text: title }), el('p', { text: 'As the map shows it on screen. Every order after this one uses it.' }),
    el('div', { cls: 'chips big' + (ends.length === 4 ? ' four' : '') }, ...ends.map(v => el('button', { cls: 'chip', 'aria-pressed': String(v === now), text: name(v), on: { click: () => { dlg.classList.remove('on'); if (v !== now) set(v); } } }))),
    el('div', { cls: 'row' }, el('button', { cls: 'btn alt', text: 'Cancel', on: { click: () => dlg.classList.remove('on') } })));
  dlg.classList.add('on');
}
const placedBy = f => f.area && f.area !== f.code ? (isDisplayKind(pre(f.area)) ? `put in the ${f.area} area` : `put on the ${f.area} shelf`) : '';
const REVIEW_WHAT = [['spot', 'Wrong spot on the map'], ['order', 'Wrong time in the route'], ['read', 'Aisle or section read wrong'], ['other', 'Something else']];
function reviewCard(it, f, q) {
  const o = state.order, m = state.marks, code = fixCode(it.code), sams = isSams(), ok = validCode(code);
  const keep = () => { o.flags = { ...o.flags }; if (o.log) { o.log.flags = JSON.parse(JSON.stringify(o.flags)); o.log.updated = Date.now(); } saveOrder(); logPersist(); };   // notes and fixes: saved, not logged as events
  const did = t => { f.fixed = [...(f.fixed || []), t]; keep(); flash('Saved with the map'); renderPanel(); };
  const btn = (text, fn) => el('button', { cls: 'btn alt small', text, on: { click: fn } });
  const fixes = [];
  if (ok && state.map) fixes.push(btn('Show on map', () => { window.scrollTo({ top: 0, behavior: 'smooth' }); centerOn(f.at && f.at[0] || q && q.x || 0, f.at && f.at[1] || q && q.y || 0, Math.max(state.view.s, 0.5)); }));
  const sh = ok && !sams ? shelfOf(code) : '', b = sh ? m.blocks.find(x => x.codes.includes(sh)) : null;
  if (b && !isTable(b.prefix) && (b.start || groupLen(b) >= ASK_LEN * shelfPitch())) {
    const label = b.codes.length === 1 ? b.codes[0] : `${b.codes[0]} to ${b.codes[b.codes.length - 1]}`;
    fixes.push(btn(b.start ? `Section 1 of ${sh}: other end?` : `Which end of ${sh} is section 1?`, () => endDialog(`Which end of ${label} is section 1?`, b.axis, b.start,
      v => { pushUndo(); b.start = v; scheduleSave(); did(`${label}: section 1 set to the ${v} end`); })));
  }
  const zk = ok && !sams ? zoneKey(code) : null;
  if (ok && !sams && isDisplayKind(pre(code)) && zk !== code) fixes.push(btn(`Paint ${code} on its own`, () => { state.sel.zone = code; f.fixed = [...(f.fixed || []), `opened Displays to paint ${code}`]; keep(); openStore(state.store.id, { tab: 'maps', step: 'displays' }); }));
  const zs = zk ? zoneStrips().find(z => z.code === zk) : null;
  if (zs) fixes.push(btn(`Section 1 of the ${zk} area?`, () => endDialog(`Which end of the ${zk} area is section 1?`, zs.axis, (m.zoneStart || {})[zk] || null,
    v => { pushUndo(); m.zoneStart = { ...(m.zoneStart || {}), [zk]: v }; scheduleSave(); did(`${zk} area: section 1 set to the ${v} end`); })));
  if (ok && !onMapCode(code)) fixes.push(btn(`Add ${code} to the map`, () => quickAddAisle(it)));
  if (ok) fixes.push(btn('Tap where it really was', () => { f.fixed = [...(f.fixed || []), 'tapped where it really was']; keep(); window.scrollTo({ top: 0, behavior: 'smooth' }); startFix([it], 'place'); }));
  const note = el('textarea', { rows: 2, placeholder: 'What happened? (optional)', 'aria-label': `What happened with ${it.name || code}` });
  note.value = f.note || '';
  note.addEventListener('change', () => { f.note = note.value.trim().slice(0, 1000); keep(); });
  const where = f.stop ? `Stop ${f.stop} of ${f.of}` : 'Not on the route';
  return el('div', { cls: 'card review' },
    el('div', { cls: 'rhead' }, it.img ? el('img', { cls: 'thumb', src: it.img, alt: '' }) : null,
      el('span', { cls: 'grow' }, el('b', { text: it.name || code || 'Item' }), el('span', { cls: 'note', text: `${code || 'no aisle'} · ${it.sec >= 100 ? 'end cap' : 'section ' + it.sec}` })),
      el('button', { cls: 'linkbtn', text: 'Remove', on: { click: () => { o.flags = { ...o.flags }; delete o.flags[it.id]; logEvent('unreview', { ids: [it.id] }); renderPanel(); } } })),
    el('p', { cls: 'note', text: `${where}${placedBy(f) ? ', ' + placedBy(f) : ''}${f.how ? `. The app said: ${f.how}` : ''}.` }),
    el('p', { cls: 'sl', text: 'What was wrong?' }),
    el('div', { cls: 'chips' }, ...REVIEW_WHAT.map(([k, t]) => el('button', { cls: 'chip', 'aria-pressed': String(f.what === k), text: t, on: { click: () => { f.what = f.what === k ? '' : k; keep(); renderPanel(); } } }))),
    f.what === 'read' ? el('p', { cls: 'note', text: 'Open Items on the order to fix its aisle or section, then plan again.' }) : null,
    f.what === 'order' ? el('p', { cls: 'note', text: 'Back and forth along an aisle usually means section 1 is set at the wrong end. A stop far from the rest usually means the item was placed in the wrong spot.' }) : null,
    fixes.length ? el('p', { cls: 'sl', text: 'Fix the map' }) : null,
    fixes.length ? el('div', { cls: 'row wrap' }, ...fixes) : null,
    (f.fixed || []).length ? el('p', { cls: 'note good', text: 'Done: ' + f.fixed.join('; ') }) : null,
    note);
}
function reviewIds() { const o = state.order; return Object.keys(o.flags || {}).filter(id => o.items.some(it => it.id === id)); }
function closeReview(reviewed) {
  const o = state.order;
  o.reviewing = false;
  if (reviewed) { o.reviewed = true; logEvent('reviewed', { n: reviewIds().length }); }
  saveOrder(); renderAll();
}
function reviewPage(head) {
  const o = state.order, ids = reviewIds(), n = ids.length;
  const placed = state.map ? placeItems(o.items) : [], byId = new Map(placed.map(q => [q.it.id, q]));
  const add = () => {
    const body = $('#dialogBody'), dlg = $('#dialog'); body.classList.add('big');
    const rest = o.items.filter(it => !(o.flags || {})[it.id]);
    body.replaceChildren(el('h3', { text: 'Which item was off?' }),
      ...rest.map(it => el('button', { cls: 'btn alt wide', text: `${it.name || it.code || 'Item'} (${it.code || 'no aisle'} · section ${it.sec})`, on: { click: () => {
        dlg.classList.remove('on'); const q = byId.get(it.id) || { it, x: 0, y: 0, how: '', code: fixCode(it.code) };
        o.flags = { ...(o.flags || {}), [it.id]: { ...flagSnap({}, q), stop: 0, of: 0, what: '', note: '', fixed: [], later: true } }; o.reviewed = false; logEvent('review', { ids: [it.id], later: true }); renderPanel(); } } })),
      el('button', { cls: 'btn alt', text: 'Cancel', on: { click: () => dlg.classList.remove('on') } }));
    dlg.classList.add('on');
  };
  return [head,
    el('div', { cls: 'card' }, el('h3', { text: 'Review this order' }),
      el('p', { text: n ? `You marked ${n} item${n === 1 ? '' : 's'} for review. Say what was wrong and fix the map if you can; every order after this one uses the fix.` : 'Nothing is marked for review. Pick an item that was off, or send a report about the order.' }),
      el('button', { cls: 'linkbtn', text: n ? 'Add another item from this order' : 'Pick an item from this order', on: { click: add } })),
    ...ids.map(id => reviewCard(o.items.find(it => it.id === id), o.flags[id], byId.get(id))),
    el('div', { cls: 'card' }, el('h3', { text: 'Tell the app maker' }),
      el('p', { text: "If a fix here doesn't cover it, or you have an idea, send a report. It carries this order and your map, so the problem can be found and fixed." }),
      el('button', { cls: 'btn alt', text: 'Write a report', on: { click: () => { o.reviewing = 'report'; renderPanel(); window.scrollTo({ top: 0 }); } } })),
    el('div', { cls: 'row' }, el('button', { cls: 'btn go', text: 'Done reviewing', on: { click: () => closeReview(true) } }),
      el('button', { cls: 'btn alt', text: 'Later', on: { click: () => closeReview(false) } }))];
}

// ---------- reports ----------
// A report is a file: the app and phone, settings, the map file, this order's log (items, routes, check times), where each
// item was placed, the items marked for review with their notes, and what the driver wrote. Item names and photos are
// what a customer bought, so they're left out unless the driver ticks the box; aisle codes and sections always go.
// It goes by email: the phone's share sheet takes the file and the text, so any mail app works and no account is needed.
const REPORT_EMAIL = 'ShopBetter.ForStrangers@gmail.com';
function reportName() { const d = new Date(), z = v => String(v).padStart(2, '0'); return `shop-better-report-${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}.json`; }
// The map file is the slow part, so it's fetched once when the report page opens; the rest is put together on the tap,
// so the share sheet still opens (phones only allow that right after a tap).
async function reportMap() {
  try { if (!state.store.id) await saveStore(); return JSON.parse((await mapFileFor(state.store.id)).json); }
  catch (e) { return { error: String(e && e.message || e), ...(state.map ? serialize(false) : {}) }; }
}
async function buildReport() {
  const o = state.order, R = o.report || {};
  return { ...reportData(), map: await (R.mapP || (R.mapP = reportMap())) };
}
function reportData() {
  const o = state.order, R = o.report || {}, names = !!R.names;
  const swaps = names ? [] : o.items.filter(it => it.name && it.name.length > 2).map(it => [it.name, it.code || 'item']).sort((a, b) => b[0].length - a[0].length);
  const strip = s => { for (const [a, b] of swaps) s = s.split(a).join(b); return s; };
  const scrub = v => Array.isArray(v) ? v.map(scrub) : v && typeof v === 'object'
    ? Object.fromEntries(Object.entries(v).filter(([k]) => k !== 'img').map(([k, x]) => [k, k === 'name' && !names ? '' : scrub(x)])) : typeof v === 'string' ? strip(v) : v;
  const placed = state.map ? placeItems(o.items).map(q => ({ id: q.it.id, code: q.code, sec: q.it.sec, x: q.x == null ? null : Math.round(q.x), y: q.y == null ? null : Math.round(q.y), how: q.how || '', why: q.why || '' })) : [];
  const r = o.result;
  const order = scrub(o.log || null);
  // with names left out, the reader's lines keep only aisle lines, prices and tags; the rest (item names) become …
  if (order && order.reads && !names) for (const rd of order.reads) rd.lines = rd.lines.map(l => /\[order header\]|aisle|section|\||\$|qty|perish/i.test(l) ? l : l.replace(/^(-?\d+) .*/, '$1 …'));
  return {
    kind: 'shop-better-report', v: 2, app: APP_VERSION, made: new Date().toISOString(), mapStamp: mapStamp(), shoppedOn: (o.log && o.log.app) || '',
    device: { ua: navigator.userAgent, screen: [screen.width, screen.height], window: [innerWidth, innerHeight], dpr: devicePixelRatio || 1, lang: navigator.language },
    settings: { ...settings }, store: { name: state.store.name || '', sample: !!state.store.sample, kind: state.marks.kind || 'walmart' },
    what: R.what || '', better: R.better || '', names,
    flags: scrub(o.flags || {}), pins: o.pins || {}, options: { start: o.start, end: o.end, cold: !!o.cold },
    items: scrub(o.items), done: o.done, picked: o.picked || {}, cart: (() => { const p = cartPlan(); return { orders: p.orders.map(g => ({ letter: g.letter, liters: +g.inCart.toFixed(1), units: g.units, spot: g.tag || '' })), under: p.under.map(u => u.it.id) }; })(), weighTogether: !!settings.weighTogether, scales: (state.marks.scales || []).length, order, placed,
    route: r ? { stops: r.stops.map(st => st.kind === 'scale' ? ['scale', ...st.items.map(p => p.it.id)] : st.items.map(p => p.it.id)), start: r.startName, end: r.endName, total: Math.round(r.total), app: isFinite(r.app) ? Math.round(r.app) : null } : null,
  };
}
function reportTitle() {
  const o = state.order, R = o.report || {}, first = (R.what || '').split('\n')[0].trim(), n = reviewIds().length;
  const cut = first.length > 70 ? first.slice(0, 70).replace(/\s+\S*$/, '') + '…' : first;     // at a word, not mid-word
  return `Report: ${cut || (n ? `${n} item${n === 1 ? '' : 's'} marked for review` : 'an order')}`;
}
function reportText(data, file) {
  const o = state.order, R = o.report || {}, names = !!R.names, clip = (s, n) => (s || '').length > n ? s.slice(0, n) + '…' : (s || '');
  const what = Object.fromEntries(REVIEW_WHAT);
  const flagLines = Object.entries(o.flags || {}).map(([id, f]) => {
    const it = o.items.find(x => x.id === id) || {};
    return `- ${names && it.name ? clip(it.name, 60) + ', ' : ''}${f.code || it.code || '?'} section ${f.sec}${f.stop ? ` (stop ${f.stop} of ${f.of}` : ' (not on the route'}${placedBy(f) ? ', ' + placedBy(f) : ''})` +
      `${f.what ? `: ${what[f.what]}` : ''}${f.note ? `. "${clip(names ? f.note : data.flags[id] && data.flags[id].note, 300)}"` : ''}${(f.fixed || []).length ? `. Fixed in the app: ${f.fixed.join('; ')}` : ''}`;
  });
  const h = t => t + ':';
  return [h('What happened'), clip(data.what, 1500) || '(not filled in)', '', h('What would make it better'), clip(data.better, 1500) || '(not filled in)', '',
    ...(flagLines.length ? [h('Items marked for review'), ...flagLines, ''] : []),
    h('Details'), `Shop Better ${APP_VERSION}${data.shoppedOn && data.shoppedOn !== APP_VERSION ? ` (order shopped on ${data.shoppedOn})` : ''}${(() => { const rs = ((o.log || {}).events || []).filter(e => e.e === 'route' && e.map); const last = rs[rs.length - 1]; return last && last.map !== data.mapStamp ? ' · map changed since the last route' : ''; })()} · ${data.store.kind === 'sams' ? "Sam's Club" : 'Walmart'} map${data.store.name ? ` "${clip(data.store.name, 60)}"` : ''} · ${o.items.length} items${data.route ? ` · ${data.route.stops.length} stops` : ''} · cold last ${o.cold ? 'on' : 'off'} · ${data.device.window.join('x')} window`, '',
    `Report file: ${file} (attached)`].join('\n');
}
function reportPage(head) {
  const o = state.order, R = o.report = o.report || { what: '', better: '', names: false, file: reportName() };
  if (!R.mapP) R.mapP = reportMap();                     // ready by the time Send is tapped
  const area = (k, label, ph) => { const t = el('textarea', { rows: 4, placeholder: ph, 'aria-label': label }); t.value = R[k] || ''; t.addEventListener('input', () => { R[k] = t.value.slice(0, 4000); }); return el('label', { cls: 'sl' }, label, t); };
  const box = el('input', { type: 'checkbox' }); box.checked = !!R.names; box.addEventListener('change', () => { R.names = box.checked; });
  const status = el('p', { cls: 'note', text: R.sent ? R.sent : '' });
  const say = t => { status.textContent = t; R.sent = t; };
  const copyAddr = () => { try { navigator.clipboard.writeText(REPORT_EMAIL).catch(() => {}); } catch (e) { /* the address is on screen */ } };
  // email: the report file and the text, through the phone's share sheet; the address is copied to paste into To
  const email = async () => {
    copyAddr();
    say('Getting the report ready');
    try {
      const data = await buildReport(), json = JSON.stringify(data), subject = reportTitle(), body = reportText(data, R.file) + '\n\nSent from Shop Better';
      for (const type of ['application/json', 'text/plain']) {
        const f = new File([json], type === 'text/plain' ? R.file.replace(/\.json$/, '.txt') : R.file, { type });
        if (navigator.canShare && navigator.canShare({ files: [f], title: subject, text: body })) {
          try { await navigator.share({ files: [f], title: subject, text: body }); logEvent('report', { file: R.file, names: !!R.names, how: 'email' }); say(`Sent to your email app. If To was empty, paste ${REPORT_EMAIL} (it's copied).`); return; }
          catch (e) { if (e && e.name === 'AbortError') { say(''); return; } }
        }
      }
      // no share sheet with files here (a computer): save the file and open a new email to attach it to
      downloadBlob(new Blob([json], { type: 'application/json' }), R.file);
      location.href = `mailto:${REPORT_EMAIL}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body.replace('(attached)', '(attach it from your downloads)'))}`;
      logEvent('report', { file: R.file, names: !!R.names, how: 'mailto' });
      say(`The report file is in your downloads. Attach it to the email that opened, to ${REPORT_EMAIL}.`);
    } catch (e) { say('Could not make the report: ' + (e && e.message || e)); }
  };
  return [head,
    el('div', { cls: 'card' }, el('h3', { text: 'Send a report' }),
      el('p', { text: 'Describe what went wrong or what would make the app better. The report file carries this order and your map so the problem can be found and fixed.' }),
      area('what', 'What happened?', 'Like: GR2 items were sent to the GR1 area up front, but GR2 is by the coolers.'),
      area('better', 'What would make it better?', 'Like: let me paint GR2 on its own.'),
      el('label', { cls: 'checkrow' }, box, el('span', {}, el('b', { text: 'Include item names and photos' }), el('span', { cls: 'note', text: ' They show what the customer bought. Aisles and sections are always included.' }))),
      el('button', { cls: 'btn go big', text: 'Email the report', on: { click: email } }),
      el('p', { cls: 'note' }, 'Opens your email app with the report attached and your words filled in. Send it to ',
        el('button', { cls: 'linkbtn', text: REPORT_EMAIL, title: 'Copy the address', on: { click: () => { copyAddr(); flash('Address copied'); } } }), " (tap to copy; it's copied for you too). Only the app maker sees it."),
      status,
      el('p', { cls: 'note', text: "The file holds the map, this order's aisles and sections, the routes the app planned, when each item was checked off, your notes, and your phone's screen size and browser. It names the store, but nothing about you: no account, no GPS." })),
    el('div', { cls: 'row' }, el('button', { cls: 'btn alt', text: 'Back to the review', on: { click: () => { o.reviewing = true; renderPanel(); } } }))];
}
// The next-stop bar. In split screen beside Spark it is often all that shows (a sliver), so it carries everything
// needed to walk on: which stop of how many, the aisle and section in big type, who each item is for, a check button
// and a way to take the last check back. With more height there's also the stop after it and a Show on map button.
const svgIcon = d => { const ns = 'http://www.w3.org/2000/svg', svg = document.createElementNS(ns, 'svg'), path = document.createElementNS(ns, 'path');
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true'); path.setAttribute('d', d);
  path.setAttribute('fill', 'none'); path.setAttribute('stroke', 'currentColor'); path.setAttribute('stroke-width', '2'); path.setAttribute('stroke-linejoin', 'round');
  svg.append(path); return svg; };
// A glimpse of the map for the sliver, where the full map doesn't fit: the area around the next item, its shelf or
// display strip in gold with a tick at each section and a 1 at the end section 1 is counted from, the walk in red,
// the other stops as dots and the item itself marked with its section number. A quick check that the sections line
// up with the store, without leaving split screen.
const isSliver = () => matchMedia('(max-width:900px) and (max-height:330px)').matches;
function drawGlimpse(c, st, p) {
  if (!state.map || !c.isConnected) return;
  const box = c.getBoundingClientRect(), d = devicePixelRatio || 1, W = Math.max(40, box.width), H = Math.max(40, box.height);
  c.width = Math.round(W * d); c.height = Math.round(H * d);
  const g = c.getContext('2d'), route = state.order.result, ft = pxPerFoot() || 3, geo = p.geo;
  let b = geo ? [...geo.r] : [st.x, st.y, st.x, st.y];
  b = [Math.min(b[0], st.x), Math.min(b[1], st.y), Math.max(b[2], st.x), Math.max(b[3], st.y)];
  // keep the shelf clear of the label on top and the item name below, with room at the sides for the end badges
  const cx = (b[0] + b[2]) / 2, cy = (b[1] + b[3]) / 2, top = 42, bot = 30, side = 26, ih = Math.max(30, H - top - bot);
  const s = Math.min((W - 2 * side) / Math.max(50 * ft, b[2] - b[0]), ih / Math.max(20 * ft, b[3] - b[1])), tx = W / 2 - cx * s, ty = top + ih / 2 - cy * s;
  const scr = (x, y) => ({ x: x * s + tx, y: y * s + ty });
  g.setTransform(d, 0, 0, d, 0, 0); g.fillStyle = '#eef0f3'; g.fillRect(0, 0, W, H);
  g.setTransform(d * s, 0, 0, d * s, d * tx, d * ty); g.imageSmoothingEnabled = true; g.drawImage(state.map.src, 0, 0);
  if (route) {                                       // the walk, as on the big map
    g.lineJoin = 'round'; g.lineCap = 'round';
    for (const [w, col] of [[6, 'rgba(255,255,255,.85)'], [3.5, '#e8251a']]) {
      g.strokeStyle = col; g.lineWidth = w / s;
      for (const path of route.paths) { if (path.length < 2) continue; g.beginPath(); g.moveTo(path[0][0], path[0][1]); for (let i = 1; i < path.length; i++) g.lineTo(path[i][0], path[i][1]); g.stroke(); }
    }
  }
  g.setTransform(d, 0, 0, d, 0, 0);
  const badge = (q, text, col, ink = '#fff', small = false) => {
    const hh = small ? 16 : 20; g.font = `800 ${small ? 10 : 12}px system-ui,sans-serif`; const bw = Math.max(hh, g.measureText(text).width + 10);
    g.fillStyle = col; g.beginPath(); g.roundRect ? g.roundRect(q.x - bw / 2, q.y - hh / 2, bw, hh, hh / 2) : g.rect(q.x - bw / 2, q.y - hh / 2, bw, hh); g.fill();
    g.strokeStyle = '#fff'; g.lineWidth = 1.5; g.stroke(); g.fillStyle = ink; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(text, q.x, q.y + 0.5);
  };
  if (geo) {                                         // its shelf or strip in gold, and the sections along it
    const a = scr(geo.r[0], geo.r[1]), z = scr(geo.r[2], geo.r[3]);
    g.fillStyle = 'rgba(210,153,34,.22)'; g.strokeStyle = '#b7791f'; g.lineWidth = 2;
    // painted as separate spots: each spot on its own, not the gaps between them
    const boxes = geo.path ? geo.path.segs.map(sg => [scr(sg.box[0], sg.box[1]), scr(sg.box[2], sg.box[3])]) : [[a, z]];
    if (geo.table) {                                 // a table as it stands, at an angle if it's turned
      const t = geo.table, hl = t.len / 2, hw = t.wid / 2;
      g.beginPath(); [[hl, hw], [hl, -hw], [-hl, -hw], [-hl, hw]].forEach(([p1, p2], k) => { const q = scr(t.c[0] + t.u[0] * p1 - t.u[1] * p2, t.c[1] + t.u[1] * p1 + t.u[0] * p2); if (k) g.lineTo(q.x, q.y); else g.moveTo(q.x, q.y); });
      g.closePath(); g.fill(); g.stroke();
    } else for (const [p0, p1] of boxes) { g.fillRect(p0.x, p0.y, p1.x - p0.x, p1.y - p0.y); g.strokeRect(p0.x, p0.y, p1.x - p0.x, p1.y - p0.y); }
    if (geo.start && geo.w > 0 && geo.cnt > 0) {
      const Hh = geo.H, len = Hh ? geo.r[2] - geo.r[0] : geo.r[3] - geo.r[1], rev = geo.start === 'right' || geo.start === 'bottom';
      const at = t => { if (geo.path) return pathAt(geo.path, t); const u = rev ? len - t : t; return Hh ? [geo.r[0] + u, (geo.r[1] + geo.r[3]) / 2] : [(geo.r[0] + geo.r[2]) / 2, geo.r[1] + u]; };
      // the spot a distance falls in decides which way its tick runs (a row of coolers along a wall, then down the next wall)
      const segAt = t => { if (!geo.path) return { h: Hh, box: geo.r }; let k = 0; while (k < geo.path.segs.length - 1 && t > geo.path.segs[k].len) { t -= geo.path.segs[k].len; k++; } return geo.path.segs[k]; };
      g.strokeStyle = 'rgba(120,80,10,.85)'; g.lineWidth = 1.5;
      for (let k = 0; k <= geo.cnt; k++) {
        const t = (geo.from + k) * geo.w; if (t > (geo.plen || len) + 0.5) break;
        const q = scr(...at(t)), sg = segAt(t), b0 = scr(sg.box[0], sg.box[1]), b1 = scr(sg.box[2], sg.box[3]), half = Math.max(5, (sg.h ? b1.y - b0.y : b1.x - b0.x) / 2 + 3);
        g.beginPath();
        if (sg.h) { g.moveTo(q.x, q.y - half); g.lineTo(q.x, q.y + half); } else { g.moveTo(q.x - half, q.y); g.lineTo(q.x + half, q.y); }
        g.stroke();
      }
      // a 1 just past where section 1 is, and the count just past the far end
      const ends = (t0, t1) => { const p0 = scr(...at(t0)), p1 = scr(...at(t1)), dx = p0.x - p1.x, dy = p0.y - p1.y, d0 = Math.hypot(dx, dy) || 1; return { x: p0.x + dx / d0 * 14, y: p0.y + dy / d0 * 14 }; };
      const L0 = geo.plen || len, tEnd = Math.min(L0, (geo.from + geo.cnt) * geo.w), step = Math.min(L0 / 4, geo.w * 2) || 1;
      badge(geo.path ? ends(0, Math.min(L0, step)) : (() => { const e = shelfEnd(geo.r, geo.start), q1 = scr(e[0], e[1]), off = { left: [-12, 0], right: [12, 0], top: [0, -12], bottom: [0, 12] }[geo.start]; return { x: q1.x + off[0], y: q1.y + off[1] }; })(), '1', geo.set ? '#b7791f' : '#8c959f');
      badge(ends(tEnd, Math.max(0, tEnd - step)), String(geo.cnt), 'rgba(255,255,255,.95)', '#7a4b00', true);
    }
  }
  if (route) {                                       // the other stops as dots, the next item marked with its section
    for (const x of route.stops) { if (x === st) continue; const q = scr(x.x, x.y), done = stopDone(x);
      g.fillStyle = done ? '#8c959f' : '#101316'; g.strokeStyle = '#fff'; g.lineWidth = 1.5; g.beginPath(); g.arc(q.x, q.y, done ? 3.5 : 5, 0, 7); g.fill(); g.stroke(); }
  }
  const q = scr(p.x, p.y);
  g.fillStyle = 'rgba(232,69,30,.25)'; g.beginPath(); g.arc(q.x, q.y, 16, 0, 7); g.fill();
  badge(q, p.tag || (!p.code ? '?' : p.it.sec >= 100 ? 'end' : String(p.it.sec)), '#e8451e');
}
let glimpseTimer = 0;
addEventListener('resize', () => { clearTimeout(glimpseTimer); glimpseTimer = setTimeout(() => { if (settings.glimpse && state.tab === 'shop' && state.order.result) renderNextbar(); }, 120); });
let barKey = '';
function renderNextbar() {
  const bar = $('#nextbar'); bar.replaceChildren(); bar.classList.remove('menu', 'glimpse');
  const nb = { append: (...xs) => bar.append(...xs.filter(Boolean)) };      // leave out parts that don't apply
  const r = state.tab === 'shop' && state.map && state.order.result; if (!r) return;
  const k = r.stops.findIndex(x => !stopDone(x)), n = r.stops.length, doneN = r.stops.filter(stopDone).length;
  const o = state.order, lastDone = () => {        // the item checked off most recently
    let best = null, bt = 0;
    for (const st of r.stops) for (const p of st.items) {
      const id = p.it.id, t = st.kind === 'scale' ? o.done[id] : weighs(p.it) ? (o.picked || {})[id] || o.done[id] : o.done[id];   // a pick here, its weighing at the scale
      if (t > bt) { bt = t; best = { st, p }; }
    }
    return best;
  };
  const anyDone = r.stops.some(st => st.items.some(p => o.done[p.it.id] || inCart(st, p)));
  const undo = anyDone ? el('button', { cls: 'iconbtn undo', 'aria-label': 'Undo the last check', title: 'Undo the last check', on: { click: () => { const b = lastDone(); if (b) markItem(b.st, b.p, false); } } },
    el('span', { 'aria-hidden': 'true', text: '↶' })) : null;
  const prog = el('span', { cls: 'prog', 'aria-hidden': 'true' }, el('span', { style: `width:${Math.round(100 * doneN / n)}%` }));
  // items Spark has no location for: a heads-up first for ones to look for along the way, then, once every stop is
  // checked off, each one still not found, last
  const loose = looseLeft(), card = (it, head, note, acts) => {
    bar.classList.add('menu');
    nb.append(prog, el('span', { cls: 'mtitle' }, el('span', { cls: 'tag flag', text: head }), el('b', { cls: 'nm', text: it.name || 'Item' })),
      el('span', { cls: 'mnote', text: note }), el('div', { cls: 'macts' }, ...acts));
  };
  const watchAll = watchLeft(), lmenu = String(state.barMenu || '').startsWith('loose:') && watchAll.find(it => 'loose:' + it.id === state.barMenu);
  if (lmenu) { card(lmenu, 'No location', 'Found it, or picked a substitute?', [el('button', { cls: 'btn go', text: 'Got it', on: { click: () => checkLoose(lmenu) } }), el('button', { cls: 'btn alt', text: 'Close', on: { click: () => { state.barMenu = null; renderNextbar(); } } })]); return; }
  const heads = watchAll.find(it => !it.ack);
  const unknown = it => it.noloc ? "Spark doesn't know where this is." : 'No aisle for this one.';
  if (heads) { card(heads, heads.noloc ? 'No location' : 'No aisle', `${unknown(heads)} Keep an eye out as you shop${heads.guess ? '; your best guess is on the route too' : ', or pick a substitute'}.`,
    [el('button', { cls: 'btn go', text: 'Got it', on: { click: () => checkLoose(heads) } }), el('button', { cls: 'btn alt', text: "I'll watch for it", on: { click: () => { heads.ack = true; saveOrder(); renderNextbar(); } } })]); return; }
  if (k < 0 && loose.length) { const it = loose[0];
    card(it, it.noloc ? 'Last: no location' : 'Last: no aisle', watchOf(it) ? "Didn't turn up on the way. Ask someone, look once more, or pick a substitute." : `${unknown(it)} Ask someone, look for it, or pick a substitute.`,
      [el('button', { cls: 'btn go', text: 'Got it', on: { click: () => checkLoose(it) } }), el('button', { cls: 'btn alt', text: "Couldn't find it", on: { click: () => checkLoose(it, false) } })]); return; }
  let watching = watchAll;
  if (k < 0) { nb.append(prog, el('span', { cls: 'where' }, el('b', { text: 'All done' })), el('span', { cls: 'items1', text: `Head to ${r.endName}.` }), undo,
    el('button', { cls: 'btn go gotit', text: 'Done', on: { click: finishOrder } })); return; }
  // one item at a time, the way Spark asks for them: the next one not yet checked off at this stop
  const st = r.stops[k], todo = st.items.filter(p => !o.done[p.it.id] && !inCart(st, p)), cur = todo[0], also = todo[1], after = r.stops.slice(k + 1).find(x => !stopDone(x));
  const scale = st.kind === 'scale', wList = [...new Map(r.stops.filter(x => x.kind !== 'scale').flatMap(x => x.items).filter(p => weighs(p.it)).map(p => [p.it.id, p])).values()];
  const wTag = p => { const i = wList.findIndex(q => q.it.id === p.it.id); return i >= 0 ? `Weigh ${i + 1}/${wList.length}` : ''; };
  const thenTo = x => x.kind === 'scale' ? `Then ${x.label === 'Scale' ? 'to the scale' : 'weigh them'}: ${x.items.filter(p => !o.done[p.it.id]).length} to weigh` : `Then ${stopWhere(x)}`;
  const whereTxt = !scale ? null : `weigh ${st.items.length - todo.length + 1} of ${st.items.length}`;
  watching = watching.filter(it => it !== cur.it);           // a best guess you're standing at is the item itself
  if (state.barMenu === cur.it.id && !scale) {          // the item's own options, in place of the bar so they fit a sliver too
    const flagged = !!(o.flags || {})[cur.it.id], last = o.pins[cur.it.id] === 'last' && !r.stops.slice(k + 1).some(x => !stopDone(x));
    bar.classList.add('menu');
    nb.append(prog, el('span', { cls: 'mtitle' }, el('b', { text: `${cur.code} · ${cur.it.sec >= 100 ? 'end cap' : 'section ' + cur.it.sec}` }), el('span', { text: cur.it.name || '' })),
      el('div', { cls: 'macts' },
        last ? null : el('button', { cls: 'btn alt', text: 'Save for the end', on: { click: () => saveForEnd(st, cur) } }),
        el('button', { cls: 'btn alt', text: flagged ? 'Unmark review' : 'Mark for review', on: { click: () => markReview(st, cur, !flagged) } }),
        el('button', { cls: 'btn alt nothere', text: 'Not here?', on: { click: () => { state.barMenu = null; startFix([cur.it], 'found'); } } }),
        ...watchLeft().filter(it => it !== cur.it).map(it => el('button', { cls: 'btn alt', text: `Found: ${(it.name || 'item').slice(0, 24)}`, on: { click: () => checkLoose(it) } })),
        el('button', { cls: 'btn alt', text: 'Close', on: { click: () => { state.barMenu = null; renderNextbar(); } } })));
    return;
  }
  const spots = cartSpots();
  const item = p => el('span', { cls: 'it1' }, p.it.img ? el('img', { cls: 'thumb', src: p.it.img, alt: '' }) : null,
    // with a spot, the chip goes above a one-line name, so neither crowds the other in the sliver
    ...(spots.has(p.it.id) ? [el('span', { cls: 'it1col' }, orderChip(spots, p.it), el('span', { cls: 'nm one', text: p.it.name || p.code }))]
      : [orderChip(spots, p.it), el('span', { cls: 'nm', text: p.it.name || p.code })]), p.it.cold ? el('span', { cls: 'tag cold', text: 'Cold' }) : null,
    !scale && wTag(p) ? el('span', { cls: 'tag weigh', text: wTag(p) }) : null,
    (o.flags || {})[p.it.id] ? el('span', { cls: 'tag flag', text: 'Review' }) : null);
  const sec = cur.it.sec;
  const got = el('button', { cls: 'btn go gotit', 'aria-label': scale ? 'Weighed' : 'Got it', on: { click: () => markItem(st, cur, true) } }, svgIcon('M5 12.5l4.5 4.5L19 7.5'), scale ? 'Weighed' : 'Got it');
  const dots = scale ? null : el('button', { cls: 'iconbtn dots', 'aria-label': 'More for this item: save for the end, mark for review', title: 'Save for the end, mark for review', on: { click: () => { state.barMenu = cur.it.id; renderNextbar(); } } },
    el('span', { 'aria-hidden': 'true', text: '⋯' }));
  const mapIcon = () => svgIcon('M12 21s-6.5-6.1-6.5-11a6.5 6.5 0 0 1 13 0c0 4.9-6.5 11-6.5 11Z M12 12.2a2.2 2.2 0 1 0 0-4.4 2.2 2.2 0 0 0 0 4.4Z');
  if (settings.glimpse && isSliver() && state.map) {   // the sliver with a little map in place of the item row
    bar.classList.add('glimpse');
    const c = el('canvas', { cls: 'gl', role: 'img', 'aria-label': scale ? `Map around the ${st.label === 'Scale' ? 'scale' : 'spot to weigh'}` : `Map around ${cur.code}, section ${sec}` });
    nb.append(prog, el('div', { cls: 'glwrap' }, c,
        el('span', { cls: 'gllabel' }, el('span', { cls: 'glnum', text: `${k + 1}/${n}` }), el('b', { text: scale ? st.label : cur.code || 'Guess' }), el('span', { text: scale ? whereTxt : !cur.code ? 'no location' : sec >= 100 ? 'end cap' : `section ${sec}` })),
        el('span', { cls: 'glname' }, orderChip(spots, cur.it),
          el('span', { text: (cur.it.name || '') + (!scale && wTag(cur) ? ` · ${wTag(cur)}` : '') }))),
      el('div', { cls: 'glside' }, got, el('div', { cls: 'glrow' }, undo, dots,
        el('button', { cls: 'iconbtn glclose', 'aria-label': 'Hide the map', title: 'Hide the map', on: { click: () => { settings.glimpse = false; saveSettings(); renderNextbar(); } } }, el('span', { 'aria-hidden': 'true', text: '✕' })))));
    requestAnimationFrame(() => drawGlimpse(c, st, scale ? { ...cur, geo: null, x: st.x, y: st.y, tag: 'Scale' } : cur));
    const key = `${k}|${cur.it.id}`; if (key !== barKey) barKey = key;
    return;
  }
  nb.append(prog,
    el('span', { cls: 'num', 'aria-label': `Stop ${k + 1} of ${n}` }, el('b', { text: String(k + 1) }), el('small', { text: `/${n}` })),
    el('span', { cls: 'where' }, el('b', { text: scale ? st.label : cur.code || 'Guess' }), el('span', { text: scale ? whereTxt : !cur.code ? 'no location' : sec >= 100 ? 'end cap' : `section ${sec}` })),
    el('span', { cls: 'items1' }, item(cur)),
    watching.length ? el('button', { cls: 'after watch', text: `Watching for: ${watching.map(it => it.name || 'item').join(', ')}. Tap when found`, on: { click: () => { state.barMenu = 'loose:' + watching[0].id; renderNextbar(); } } })
      : also ? el('span', { cls: 'after', text: `Then ${scale ? 'weigh' : 'also here'}: ${also.it.name || also.code}` }) : after ? el('span', { cls: 'after', text: thenTo(after) }) : null,
    undo, dots,
    el('button', { cls: 'iconbtn show', 'aria-label': 'Show this stop on the map', title: 'Show on the map', on: { click: () => { if (isSliver()) { settings.glimpse = true; saveSettings(); renderNextbar(); } else centerOn(st.x, st.y, Math.max(state.view.s, 0.6)); } } }, mapIcon()),
    got);
  const key = `${k}|${cur.it.id}`;
  if (key !== barKey) { const first = !barKey; barKey = key; if (!first) { bar.classList.remove('fresh'); void bar.offsetWidth; bar.classList.add('fresh'); setTimeout(() => bar.classList.remove('fresh'), 450); } }
}
// One note per kind of problem on a stop, with its sections listed together ("sections 22, 29 and 19 don't fit ...")
function stopNotes(st) {
  const groups = new Map(), and = a => a.length < 3 ? a.join(' and ') : a.slice(0, -1).join(', ') + ' and ' + a[a.length - 1];
  for (const p of st.items) {
    if (!p.how) continue;
    const m = p.how.match(/^section (\d+) /), k = p.code + '|' + (m ? p.how.slice(m[0].length) : p.how);
    const g = groups.get(k) || { code: p.code, how: p.how, secs: [] }; if (m && !g.secs.includes(m[1])) g.secs.push(m[1]); groups.set(k, g);
  }
  return [...groups.values()].map(g => `${g.code}: ${g.secs.length > 1 ? g.how.replace(/^section \d+ doesn't fit/, `sections ${and(g.secs)} don't fit`).replace(/^section \d+ is past/, `sections ${and(g.secs)} are past`).replace("so it's at", "so they're at") : g.how}`);
}
function renderBusy() { const b = $('#routeBusy'); if (b) b.textContent = state.order.busy; }

function panelShop() {
  const o = state.order, m = state.marks;
  if (!o.loaded) {
    o.loaded = true; loadOrder();
    // an order under way that had a route (the phone closed the app mid-shop): plan the rest straight away
    if (!o.home && o.items.length && o.log && o.log.events.some(x => x.e === 'route') && !o.result) setTimeout(() => { if (!o.result && !o.busy && !o.home) findRoute(); }, 0);
  }
  const out = [el('button', { cls: 'storeswitch', 'aria-label': `${state.store.name || 'This store'}. Change store`, on: { click: storeSwitcher } },
    el('span', { cls: 'grow' }, el('b', { text: state.store.name || 'This store' }), el('span', { cls: 'note', text: state.store.sample ? 'Made-up sample store' : state.map.built ? 'Map made ' + fmtDate(state.map.built) : '' })),
    el('span', { cls: 'chev', 'aria-hidden': 'true', text: '▾' }))];
  if (o.reading) {
    out.push(el('div', { cls: 'card' }, el('b', { id: 'readNote', text: o.reading.note }), el('p', { cls: 'note', text: (o.reading.merge ? 'Looking for items that are new since the order was read. Your check marks stay. ' : '') + 'The screenshots are read here on this phone and never uploaded.' })));
    return out;
  }
  if (o.busy) { out.push(el('div', { cls: 'card' }, el('b', { id: 'routeBusy', text: o.busy }))); return out; }
  if (o.reviewing && o.items.length && !o.result) return o.reviewing === 'report' ? reportPage(out[0]) : reviewPage(out[0]);
  const pick = (label, cls, merge = false) => el('label', { cls: cls + ' file' }, label,
    el('input', { type: 'file', accept: 'image/*', multiple: true, 'aria-label': label, on: { change: e => { const fs = [...e.target.files]; e.target.value = ''; if (fs.length) readOrder(fs, { merge }); } } }));
  const sampleOrder = state.store.sample ? el('button', { cls: 'btn alt', text: 'Use the sample order', on: { click: useSampleOrder } }) : null;
  if (o.home && o.items.length) return shopHome(out[0], pick, sampleOrder);
  if (!o.items.length && !o.note) return shopHome(out[0], pick, sampleOrder);
  if (!o.items.length) {
    getPairs().catch(() => { /* it loads again when screenshots are chosen */ });       // load the reader while screenshots are picked
    out.push(el('div', { cls: 'card' }, el('h3', { text: 'Add the order' }),
      el('p', { text: "Screenshots of the order's Shopping Preview in Spark: one long scrolling screenshot, or a few that overlap. The app reads each item's aisle and section." }),
      el('div', { cls: 'row' }, pick('Choose screenshots', 'btn go big'), sampleOrder),
      el('div', { cls: 'row' }, el('button', { cls: 'btn alt small', text: 'Type the items instead', on: { click: () => { o.items.push({ id: Math.random().toString(36).slice(2, 9), name: '', code: '', sec: 1 }); logStart('typed'); logEvent('add'); renderPanel(); } } }),
        el('button', { cls: 'linkbtn', text: 'How to take these screenshots', on: { click: () => openHelp('order') } }))));
    if (o.note) out.push(el('p', { cls: 'note bad', text: o.note }));
    out.push(pastOrdersBox(state.store.id));
    return out;
  }
  const r = o.result;
  if (r) {
    const left = r.stops.filter(x => !stopDone(x)).length, next = r.stops.findIndex(x => !stopDone(x));
    const saved = isFinite(r.app) && r.app > 0 && isFinite(r.total) ? Math.round(100 * (1 - r.total / r.app)) : null;
    const extra = isFinite(r.free) && r.free > 0 && r.total > r.free ? Math.round(100 * (r.total / r.free - 1)) : 0;
    const st0 = storeStats[state.store.id], itemsLeft = o.items.filter(it => !o.done[it.id]).length;
    if (!st0) orderStats(state.store.id).then(() => { if (storeStats[state.store.id] && storeStats[state.store.id].per && state.tab === 'shop') renderPanel(); }).catch(() => {});
    const minLeft = st0 && st0.per && itemsLeft ? Math.max(1, Math.round(itemsLeft * st0.per / 60)) : null;
    const tile = (big, small, cls) => el('div', cls ? { cls } : {}, el('b', { text: big }), el('span', { text: small }));
    const tiles = [tile(String(left), left === r.stops.length ? (left === 1 ? 'stop' : 'stops') : `of ${r.stops.length} stops left`),
      saved != null && saved > 0 ? tile(`${saved}%`, "less walking than Spark's list", 'good') : null,
      minLeft != null ? tile(`${minLeft} min`, `left at your pace (${Math.round(st0.per)} s an item)`) : tile(String(itemsLeft), itemsLeft === 1 ? 'item left' : 'items left')].filter(Boolean);
    out.push(el('div', { cls: 'card' },
      el('div', { cls: 'sumtiles', style: `grid-template-columns:repeat(${tiles.length},minmax(0,1fr))` }, ...tiles),
      el('div', { cls: 'progline', 'aria-hidden': 'true' }, el('span', { style: `width:${Math.round(100 * (r.stops.length - left) / Math.max(1, r.stops.length))}%` })),
      el('p', { cls: 'note', text: `From ${r.startName} to ${r.endName}.${saved != null && saved <= 0 ? " Spark's list was already about as short as it gets." : ''}` }),
      extra > 0 ? el('p', { cls: 'note', text: `Your route options add about ${extra}% to the walk.` }) : null,
      r.unreachable ? el('p', { cls: 'note bad', text: `${r.unreachable} stop${r.unreachable === 1 ? '' : 's'} couldn't be reached on the map's floor.` }) : null,
      !left ? el('div', { cls: 'row' }, el('p', { text: `All done. Head to ${r.endName}.` }), el('button', { cls: 'btn go', text: 'Done', on: { click: finishOrder } })) : null,
      el('div', { cls: 'row' }, el('button', { cls: 'btn alt small', text: 'Whole route', on: { click: () => fit() } }),
        el('button', { cls: 'btn alt small', text: 'New order', on: { click: () => askDialog('Start a new order?', 'This order and its check marks are kept under Past orders.', 'New order', () => { freshOrder(); renderAll(); }, 'Cancel', 'btn') } })),
      left ? el('p', { cls: 'note', text: 'Did the customer add items, or are you somewhere else? Your check marks stay either way.' }) : null,
      left ? el('div', { cls: 'row' }, pick('Update the list', 'btn alt small', true),
        el('button', { cls: 'btn alt small', text: "Replan from where I am", on: { click: () => setMode('here') } })) : null));
    const cart = cartCard(r); if (cart) out.push(cart);
    if (o.stale) out.push(el('div', { cls: 'card warn' }, el('b', { text: 'The list changed' }), el('p', { text: 'The route still shows the list as it was. Plan the rest again to include the changes.' }),
      el('button', { cls: 'btn go small', text: 'Update the route', on: { click: () => { o.stale = false; reroute(); } } })));
    const list = el('ol', { cls: 'stops' }), spots = cartSpots();
    r.stops.forEach((st, k) => {
      const key = stopKey(st), done = stopDone(st), open = o.open === key, pinned = st.items.map(p => o.pins[p.it.id]).find(Boolean);
      const setPin = v => { for (const p of st.items) { if (v) o.pins[p.it.id] = v; else delete o.pins[p.it.id]; } logEvent('pin', { what: `${v === 'first' ? 'Do first' : v === 'last' ? 'Save for the end' : 'Unpinned'}: ${stopWhere(st)}` }); reroute(); };
      const flagged = st.items.some(p => (o.flags || {})[p.it.id]);
      list.append(el('li', { cls: (done ? 'done' : '') + (k === next ? ' next' : ''), 'data-stop': String(k) },
        el('button', { cls: 'stopmain', 'aria-pressed': String(done), 'aria-label': `Stop ${k + 1}, ${stopWhere(st)}. ${done ? 'Checked off. Tap to undo.' : 'Tap to check off.'}`, on: { click: () => markStop(st, !done) } },
          el('span', { cls: 'num', text: done ? '✓' : String(k + 1) }),
          el('span', { cls: 'grow' }, el('b', { text: stopWhere(st) }),
            ...st.items.map(p => el('span', { cls: 'item' }, p.it.img ? el('img', { cls: 'thumb', src: p.it.img, alt: '' }) : null, orderChip(spots, p.it),
              el('span', { cls: 'nm', text: `${p.it.name || p.code}${st.items.length > 1 && p.it.sec !== st.items[0].it.sec ? ` (section ${p.it.sec})` : ''}` }),
              p.it.cold ? el('span', { cls: 'tag cold', text: 'Cold' }) : null, p.it.added ? el('span', { cls: 'tag new', text: 'New' }) : null,
              st.kind === 'scale' ? (o.done[p.it.id] ? el('span', { cls: 'tag', text: 'Weighed' }) : null) : inCart(st, p) && !o.done[p.it.id] ? el('span', { cls: 'tag weigh', text: 'In the cart to weigh' }) : weighs(p.it) && !o.done[p.it.id] ? el('span', { cls: 'tag weigh', text: 'Weigh later' }) : null)),
            pinned ? el('span', { cls: 'tag', text: pinned === 'first' ? 'Done first' : 'Saved for the end' }) : null,
            flagged ? el('span', { cls: 'tag flag', text: 'Marked for review' }) : null,
            ...stopNotes(st).map(t => el('span', { cls: 'note', text: t })),
            ...st.items.filter(p => p.it.check).map(p => el('span', { cls: 'note bad', text: `Check: the ${p.it.check}` })))),
        el('button', { cls: 'btn alt small', text: open ? 'Less' : 'More', 'aria-expanded': String(open), 'aria-label': `More for stop ${k + 1}`, on: { click: () => { o.open = open ? null : key; renderPanel(); } } }),
        open && st.kind === 'scale' ? el('div', { cls: 'acts' },
          el('button', { cls: 'btn alt small', text: 'Show on map', on: { click: () => centerOn(st.x, st.y, Math.max(state.view.s, 0.6)) } }),
          el('p', { cls: 'note', text: st.label === 'Scale' ? 'Every item priced by the pound is weighed here, after the last one is in the cart.' : 'No scale is marked on this map, so they are weighed right after the last one is in the cart. Mark the scale in Maps, under Doors, and the route plans the walk to it.' })) : null,
        open && st.kind !== 'scale' ? el('div', { cls: 'acts' },
          el('button', { cls: 'btn alt small', text: 'Show on map', on: { click: () => centerOn(st.x, st.y, Math.max(state.view.s, 0.6)) } }),
          el('button', { cls: 'btn alt small', text: 'Not here?', on: { click: () => notHere(st) } }),
          ...[...new Set(st.items.map(p => p.code).filter(c => !isSams() && validCode(c) && num(c) % 2 === 0 && shelfOf(c) !== c && onMapCode(c)))].map(c =>
            el('button', { cls: 'btn alt small', text: `Mark where ${c} is`, on: { click: () => { state.sel.addCode = c; state.sel.addFor = c; startFix(st.items.filter(p => p.code === c).map(p => p.it), 'aisle'); } } })),
          !done ? el('button', { cls: 'btn alt small', text: "I'm here: plan the rest", on: { click: () => { markStop(st, true); findRoute({ from: { x: st.x, y: st.y } }); } } }) : null,
          pinned !== 'first' ? el('button', { cls: 'btn alt small', text: 'Do first', on: { click: () => setPin('first') } }) : null,
          pinned !== 'last' ? el('button', { cls: 'btn alt small', text: 'Save for the end', on: { click: () => setPin('last') } }) : null,
          el('button', { cls: 'btn alt small', text: flagged && st.items.length === 1 ? 'Unmark review' : 'Mark for review', on: { click: () => reviewPick(st) } }),
          pinned ? el('button', { cls: 'btn alt small', text: 'Unpin', on: { click: () => setPin(null) } }) : null) : null));
    });
    out.push(el('p', { cls: 'note', text: 'Tap a stop to check it off. More has Not here?, Save for the end and Mark for review.' }), list);
    const lost = o.items.filter(it => !fixCode(it.code));            // best guesses too: they can still be looked for
    if (lost.length) out.push(el('div', { cls: 'card' }, el('b', { text: 'No location' }),
      el('p', { cls: 'note', text: 'These have no aisle. For each, pick where it goes (the end, or a best guess on the map), and whether to look for it along the way too.' }),
      ...lost.map(it => el('div', { cls: 'unplaced' }, el('span', {}, el('b', { text: it.name || 'Item' }), o.done[it.id] ? el('span', { cls: 'tag', text: 'Checked off' }) : null),
        planChips(it),
        o.done[it.id] ? el('button', { cls: 'btn alt small', text: 'Undo check', on: { click: () => { delete o.done[it.id]; logEvent('uncheck', { where: 'no location', ids: [it.id] }); renderPanel(); } } })
          : el('button', { cls: 'btn small', text: 'Got it', on: { click: () => checkLoose(it) } })))));
    const unplaced = r.unplaced.filter(p => !noLoc(p.it));
    if (unplaced.length) out.push(el('div', { cls: 'card warn' }, el('b', { text: 'Not on the route' }),
      ...unplaced.map(p => {
        const missing = validCode(p.code) && !onMapCode(p.code);
        return el('div', { cls: 'unplaced' }, el('span', { text: `${p.it.name || 'Item'} (${p.code || 'no aisle'}): ${p.why}` }),
          el('div', { cls: 'row' },
            missing ? el('button', { cls: 'btn small', text: `Add ${p.code} to the map`, on: { click: () => quickAddAisle(p.it) } }) : null,
            validCode(p.code) ? el('button', { cls: 'btn alt small', text: missing ? 'Just this item' : 'Place it on the map', on: { click: () => startFix([p.it], 'place') } }) : null));
      }),
      el('p', { cls: 'note', text: 'Adding an aisle saves it with the map, so every order after this one uses it. "Just this item" only saves this aisle and section.' })));
  }
  // the item list
  const unsure = o.items.filter(it => fixCode(it.code) && (it.check || !onMapCode(fixCode(it.code)))).length, nol = o.items.filter(it => !fixCode(it.code)).length;
  const fix = el('details', { open: (o.itemsOpen != null ? o.itemsOpen : !r || unsure) ? true : undefined, on: { toggle: e => { o.itemsOpen = e.target.open; } } }, el('summary', { text: `Items (${o.items.length})${unsure ? `, ${unsure} to check` : ''}${nol ? `, ${nol} with no location` : ''}` }));
  const rows = el('ul', { cls: 'list items' });
  const nextLetter = l => ({ '': 'A', A: 'B', B: 'C', C: 'D', D: '' })[l || ''];
  for (const it of o.items) {
    const code = fixCode(it.code), onMap = onMapCode(code);
    const upd = (k, v) => {                 // a change that moves a stop leaves the route out of date instead of dropping it
      it[k] = v;
      if (o.result && (k === 'code' || k === 'sec' || k === 'cold')) o.stale = true;
      logEvent('edit', { what: `${k} of ${it.name || it.code || 'an item'}`, to: v });
      if (o.stale && o.result) renderPanel();
    };
    rows.append(el('li', {},
      el('input', { cls: 'in name', value: it.name, placeholder: 'Item', 'aria-label': 'Item name', on: { change: e => upd('name', e.target.value) } }),
      el('label', { cls: 'mini' }, 'Aisle', el('input', { cls: 'in code' + (onMap ? '' : ' bad'), value: it.code, 'aria-label': 'Aisle', autocapitalize: 'characters', on: { change: e => { upd('code', fixCode(e.target.value)); delete it.read; delete it.check; renderPanel(); } } })),
      el('label', { cls: 'mini' }, 'Section', el('input', { cls: 'in sec', type: 'number', inputmode: 'numeric', min: 1, value: it.sec, 'aria-label': 'Section', on: { change: e => { upd('sec', Math.max(1, +e.target.value || 1)); if (it.check) { delete it.check; saveOrder(); renderPanel(); } } } })),
      el('label', { cls: 'mini' }, 'Qty', el('input', { cls: 'in qty', type: 'number', inputmode: 'numeric', min: 1, value: qtyOf(it), 'aria-label': 'Quantity', on: { change: e => { const v = Math.max(1, Math.round(+e.target.value || 1)); upd('qty', v); if (v === 1) delete it.qty; saveOrder(); renderPanel(); } } })),
      el('button', { cls: 'chip', 'aria-label': `Order letter: ${it.letter || 'none'}. Tap to change.`, on: { click: () => { upd('letter', nextLetter(it.letter)); if (!it.letter) delete it.letter; renderPanel(); } } }, it.letter ? el('span', { cls: 'letter ' + it.letter, text: it.letter }) : el('span', { text: 'Letter' })),
      el('button', { cls: 'chip', 'aria-pressed': String(!!it.cold), text: 'Cold', on: { click: () => { upd('cold', !it.cold); if (!it.cold) delete it.cold; renderPanel(); } } }),
      settings.weighTogether && (it.perLb || pre(code) === 'AP' || typeof it.weigh === 'boolean' || typeof (settings.weighNames || {})[nameKey(it.name)] === 'boolean')
        ? el('button', { cls: 'chip', 'aria-pressed': String(weighOf(it)), text: 'Weigh', title: 'Weighed at the scale with the other items priced by the pound', on: { click: () => { setWeigh(it, !weighOf(it)); if (!it.weigh && (o.picked || {})[it.id] && !o.done[it.id]) o.done[it.id] = o.picked[it.id]; if (o.result) o.stale = true; logEvent('edit', { what: `weigh of ${it.name || it.code || 'an item'}`, to: it.weigh }); renderPanel(); } } }) : null,
      settings.cartPlan !== false ? el('button', { cls: 'chip', 'aria-pressed': String(underOf(it)), text: 'Big', title: `Goes under the cart. About ${litersTxt(spaceOf(it.name, qtyOf(it)).L)} L (${spaceOf(it.name, qtyOf(it)).how}).`, on: { click: () => { setUnder(it, !underOf(it)); logEvent('edit', { what: `under the cart: ${it.name || 'item'}`, to: it.under }); saveOrder(); renderPanel(); } } }) : null,
      el('button', { cls: 'rm', text: '×', title: 'Remove', 'aria-label': `Remove ${it.name || 'item'}`, on: { click: () => { o.items = o.items.filter(x => x !== it); if (o.result) o.stale = true; logEvent('remove', { what: `${it.name || 'item'} (${it.code || '?'} section ${it.sec})` }); renderPanel(); draw(); } } }),
      it.added ? el('span', { cls: 'tag new', text: `Added ${clock(it.added)}` }) : null,
      !code ? el('span', { cls: 'note', text: it.noloc ? 'Spark has no location for this item.' : it.guess ? 'No aisle; your best guess on the map is used.' : "No aisle for this item. If Spark shows \"Item location unavailable\" for it, Spark doesn't know either. If Spark has an aisle, type it in." }) : null,
      !code ? planChips(it) : null,
      onMap || !code ? null : el('span', { cls: 'note bad', text: !validCode(code) ? `Check this aisle: the reader couldn't make out the ? part.` : `${code} isn't on this map. If it was misread, fix it; if the map is missing it, add it.` }),
      !onMap && code && validCode(code) ? el('button', { cls: 'btn small', text: `Add ${code} to the map`, on: { click: () => quickAddAisle(it) } }) : null,
      onMap && it.read ? el('span', { cls: 'note', text: `Printed ${it.read.replace('read as ', '')}; taken as ${code}.` }) : null,
      it.check && code ? el('span', { cls: 'note bad', text: `Check this one: the ${it.check}.` }) : null));
  }
  fix.append(el('p', { cls: 'note', text: `${o.readSecs ? `Read in ${o.readSecs} seconds. ` : ''}Check the aisles the reader picked up. A red box means that aisle isn't on this map.` }), rows,
    el('div', { cls: 'row' }, el('button', { cls: 'btn alt small', text: 'Add an item', on: { click: () => { o.items.push({ id: Math.random().toString(36).slice(2, 9), name: '', code: '', sec: 1, ...(r ? { added: Date.now() } : {}) }); if (r) o.stale = true; logEvent('add'); renderPanel(); } } }),
      r ? pick('Update the list', 'btn alt small', true) : null, pick('Read a different order', 'btn alt small'), sampleOrder));
  if (!r) { const cart = cartCard(null); if (cart) out.push(cart); }
  out.push(fix);
  // route options
  const doorNames = sideNames(m.doors, 'door');
  const changed = () => { saveOrder(); if (o.result) reroute(); else renderPanel(); };
  const chip = (on, text, f) => el('button', { cls: 'chip', 'aria-pressed': String(on), text, on: { click: f } });
  const nCold = o.items.filter(it => it.cold).length;
  const opts = el(r ? 'details' : 'div', r ? { open: o.optsOpen ? true : undefined, on: { toggle: e => { o.optsOpen = e.target.open; } } } : { cls: 'card' }, r ? el('summary', { text: 'Route options' }) : el('h3', { text: 'Route options' }),
    el('label', { cls: 'switch' }, el('span', {}, 'Cold items last', el('small', { text: nCold ? `${nCold} item${nCold === 1 ? '' : 's'} in this order ${nCold === 1 ? 'is' : 'are'} tagged Perishable or marked Cold.` : 'No cold items in this order.' })),
      el('input', { type: 'checkbox', role: 'switch', checked: o.cold ? true : undefined, on: { change: e => { o.cold = e.target.checked; changed(); } } })),
    (() => { const wN = o.items.filter(weighOf).length, noScale = !isSams() && !(m.scales || []).length;
      return el('label', { cls: 'switch' }, el('span', {}, 'Weigh produce together', el('small', { text: wN ? `${wN} item${wN === 1 ? '' : 's'} priced by the pound: Got it puts each in the cart, then you weigh them all in one go${noScale ? ', right after the last one. Mark the scale in Maps, under Doors, and the route plans the walk to it.' : ' at the scale.'}` : 'No items priced by the pound in this order.' })),
        el('input', { type: 'checkbox', role: 'switch', checked: settings.weighTogether ? true : undefined, on: { change: e => { setWeighTogether(e.target.checked); logEvent('weighmode', { on: e.target.checked }); changed(); } } })); })(),
    isSams() ? null : el('label', { cls: 'switch' }, el('span', {}, 'Produce in order', el('small', { text: 'The produce tables by number (AP1, AP2, AP3…), then A1, in one go with nothing else in between. Per-pound items are weighed as soon as the last of them is in the cart.' })),
      el('input', { type: 'checkbox', role: 'switch', checked: settings.produceLoop ? true : undefined, on: { change: e => { settings.produceLoop = e.target.checked; saveSettings(); logEvent('producemode', { on: e.target.checked }); changed(); } } })),
    el('h3', { text: 'Start at' }),
    el('div', { cls: 'chips' }, chip(o.start === 'auto', m.doors.length > 1 ? 'Best door' : doorNames[0] || 'Door', () => { o.start = 'auto'; changed(); }),
      ...(m.doors.length > 1 ? m.doors.map((_, k) => chip(o.start === 'door:' + k, doorNames[k], () => { o.start = 'door:' + k; changed(); })) : [])),
    m.doors.length > 1 ? el('h3', { text: 'End at' }) : null,
    m.doors.length > 1 ? el('div', { cls: 'chips' }, chip(o.end !== 'any' && !/^door:\d+$/.test(o.end), 'The door I came in', () => { o.end = 'auto'; changed(); }),
      chip(o.end === 'any', 'Any door', () => { o.end = 'any'; changed(); }),
      ...m.doors.map((_, k) => chip(o.end === 'door:' + k, doorNames[k], () => { o.end = 'door:' + k; changed(); }))) : null,
    m.doors.length > 1 && o.start === 'auto' && o.end === 'any' ? el('p', { cls: 'note', text: 'Best door in, any door out: the route picks both, whichever makes the walk shortest.' }) : null,
    el('p', { cls: 'note', text: 'Routes end at a door. Checkout is on the way out, so it counts in the walk.' }),
    ...(usesChecks() ? (() => { const names = checkNames(), when = checkoutTime(), closed = o.closedChecks || [];
      return [el('h3', { text: 'Self-checkout closed right now' }),
        el('div', { cls: 'chips' }, ...m.checkouts.map((_, k) => { const byHours = !checkOpenAt(k, when);
          return el('button', { cls: 'chip', 'aria-pressed': String(byHours || closed.includes(k)), disabled: byHours ? true : undefined, text: names[k] + (byHours ? ' (by its hours)' : ''),
            on: { click: () => { o.closedChecks = closed.includes(k) ? closed.filter(j => j !== k) : [...closed, k]; logEvent('checkout', { what: `${names[k]} ${closed.includes(k) ? 'open again' : 'closed right now'}` }); changed(); } } }); })),
        el('p', { cls: 'note', text: `Checked for about ${clock(when.getTime())}, when you'll reach checkout. Tap one that's closed today and the route plans around it.` })]; })() : []));
  out.push(opts);
  if (o.note) out.push(el('p', { cls: 'note bad', text: o.note }));
  if (!r) out.push(el('div', { cls: 'ctabar' }, el('span', { cls: 'note', text: `${o.items.length} item${o.items.length === 1 ? '' : 's'}${unsure ? `, ${unsure} to check first` : nol ? '' : ', all on the map'}${nol ? `, ${nol} with no location` : ''}` }),
    el('button', { cls: 'btn go big wide', text: 'Find the route', on: { click: () => findRoute() } })));
  out.push(pastOrdersBox(state.store.id));
  return out;
}
// Stores to switch to, in a sheet over the shop screen
async function storeSwitcher() {
  if (storeList === null) await listStores();
  const body = $('#dialogBody'), dlg = $('#dialog'); body.classList.remove('big');
  const close = () => dlg.classList.remove('on');
  body.replaceChildren(el('h3', { text: 'Shop at' }),
    el('div', { cls: 'switchlist' }, ...(storeList || []).map(st => el('button', { cls: 'switchrow' + (st.id === state.store.id ? ' current' : ''), on: { click: () => { close(); if (st.id !== state.store.id) openStore(st.id, { tab: 'shop' }); } } },
      st.thumb ? el('img', { cls: 'thumb', src: st.thumb, alt: '' }) : el('span', { cls: 'thumb' }),
      el('span', { cls: 'grow' }, el('b', { text: st.name }), el('span', { cls: 'note', text: st.sample ? 'Sample, made-up store' : 'Map made ' + fmtDate(st.built) })),
      st.id === state.store.id ? el('span', { cls: 'tag', text: 'Here now' }) : null))),
    el('div', { cls: 'row' }, el('button', { cls: 'btn alt small', text: 'Make a map for another store', on: { click: () => { close(); newMap(); } } }),
      el('button', { cls: 'btn alt small', text: 'Close', on: { click: close } })));
  dlg.classList.add('on');
}
// How the orders at this store have gone: a few numbers from the order log, kept for the time-left estimate too
const storeStats = {};
async function orderStats(storeId) {
  const rows = await pastOrders(storeId), now = Date.now(), per = [], saved = [];
  for (const L of rows) {
    const f = logFacts(L);
    if (f.checks.length >= 5 && f.last > f.first) per.push((f.last - f.first) / 1000 / f.checks.length);
    const r0 = f.firstRoute; if (r0 && r0.spark > 0 && r0.feet > 0) saved.push(1 - r0.feet / r0.spark);
  }
  const recent = per.slice(0, 10);
  const st = { week: rows.filter(L => now - L.started < 7 * 864e5).length, total: rows.length, per: recent.length ? median(recent) : 0, best: per.length ? Math.min(...per) : 0, saved: saved.length ? median(saved.slice(0, 10)) : null };
  storeStats[storeId] = st;
  return st;
}
function statsCard(storeId) {
  const box = el('div', { cls: 'stats', 'aria-live': 'polite' });
  orderStats(storeId).then(st => {
    if (!st.total) { box.remove(); return; }
    const tile = (label, value, sub) => el('div', { cls: 'stat' }, el('span', { cls: 'note', text: label }), el('b', { text: value }), sub ? el('span', { cls: 'note', text: sub }) : null);
    box.replaceChildren(...[
      tile('Orders this week', String(st.week), `${st.total} in all`),
      st.per ? tile('Per item', `${Math.round(st.per)} s`, st.best ? `best ${Math.round(st.best)} s` : '') : null,
      st.saved != null ? tile('Walking saved', `${Math.max(0, Math.round(100 * st.saved))}%`, "vs Spark's list") : null].filter(Boolean));
  }).catch(() => box.remove());
  return box;
}
// Clear the order for a new one; the old one stays under Past orders
function freshOrder() {
  const o = state.order;
  logEnd('new');
  Object.assign(o, { items: [], result: null, done: {}, picked: {}, pins: {}, flags: {}, reviewed: false, reviewing: false, note: '', open: null, stale: false, cameIn: -1, home: false, cold: settings.coldLast, end: settings.anyExit ? 'any' : 'auto' });
  saveOrder();
}
// The store's home: a new order first, then the last one to carry on with, then past orders
function shopHome(head, pick, sampleOrder) {
  const o = state.order, L = o.log, f = L ? logFacts(L) : null, n = o.items.length;
  const doneN = o.items.filter(it => o.done[it.id]).length, finished = n > 0 && doneN === n;
  const started = L ? L.started : 0;
  const carryOn = () => { o.home = false; renderAll(); if (f && f.routes.length && !o.result) findRoute(); };
  getPairs().catch(() => { /* it loads again when screenshots are chosen */ });
  const newPick = el('label', { cls: 'btn go big file' }, 'Add Shopping Preview screenshots',
    el('input', { type: 'file', accept: 'image/*', multiple: true, 'aria-label': 'Choose screenshots', on: { change: e => { const fs = [...e.target.files]; e.target.value = ''; if (!fs.length) return; freshOrder(); readOrder(fs); } } }));
  return [head, state.store.sample ? null : whatsNew(),
    el('div', { cls: 'card neworder' }, el('h3', { text: 'New order' }),
      el('p', { text: "Screenshot the order's Shopping Preview in Spark, one long scrolling shot or a few that overlap, and add them here." }),
      newPick,
      el('div', { cls: 'links' },
        el('button', { cls: 'linkbtn', text: 'Type the items instead', on: { click: () => { freshOrder(); o.items.push({ id: Math.random().toString(36).slice(2, 9), name: '', code: '', sec: 1 }); logStart('typed'); logEvent('add'); renderPanel(); } } }),
        el('button', { cls: 'linkbtn', text: 'How to take these screenshots', on: { click: () => openHelp('order') } }),
        sampleOrder ? el('button', { cls: 'linkbtn', text: 'Use the sample order', on: { click: () => { freshOrder(); useSampleOrder(); } } }) : null)),
    n ? el('div', { cls: 'card lastorder' },
      el('div', { cls: 'row', style: 'justify-content:space-between;align-items:center' },
        el('span', {}, el('b', { text: finished ? 'Last order' : 'Order in progress' }),
          el('span', { cls: 'note', text: [started ? `${fmtDate(started)}, ${clock(started)}` : '', `${n} item${n === 1 ? '' : 's'}`, finished ? 'all checked off' : doneN ? `${doneN} checked off` : ''].filter(Boolean).join(' · ') })),
        el('button', { cls: 'btn alt small', text: finished ? 'Open' : 'Carry on', on: { click: carryOn } })),
      (() => { const fl = reviewIds().length, review = () => { o.reviewing = true; renderAll(); window.scrollTo({ top: 0 }); };
        return fl && !o.reviewed ? el('div', { cls: 'row reviewrow' }, el('span', { cls: 'tag flag', text: `${fl} marked for review` }), el('button', { cls: 'btn small', text: 'Review', on: { click: review } }))
          : el('button', { cls: 'linkbtn', text: fl ? `Reviewed (${fl}). Look again or send a report` : 'Review or report a problem', on: { click: review } }); })()) : null,
    statsCard(state.store.id),
    pastOrdersBox(state.store.id)];
}
async function useSampleOrder() {
  try { const res = await fetch('sample/sample-order.png'); if (!res.ok) throw new Error('missing'); readOrder([new File([await res.blob()], 'sample-order.png', { type: 'image/png' })]); }
  catch (e) { flash('Could not load the sample order'); }
}

function renderPanel() {
  const k = viewKind();
  if (k === 'page') { renderPage(); return; }
  const f = k === 'work' ? panelShop : { map: panelMap, fill: panelFill, codes: panelCodes, backs: panelBacks, doors: panelDoors, sections: panelSections, displays: panelDisplays, save: panelSave }[state.step];
  panel.replaceChildren(...f().filter(Boolean));
  $('#undoBtn').disabled = !state.undo.length;
  { const b = $('#dotsBtn'), st = state.tab === 'maps' && state.editing ? state.step : ''; b.hidden = !(st === 'map' || st === 'codes' || st === 'sections'); b.setAttribute('aria-pressed', String(state.showDots)); }
  if (k === 'work') { document.body.classList.toggle('shopping', !!state.order.result); renderNextbar(); keepAwake(); }
  // no route yet: on a phone the map shrinks to a strip so the order comes first
  const home = k === 'work' && !state.order.result && state.mode !== 'shelfbox' && state.mode !== 'fix' && !state.order.reviewing;      // drawing a shelf, tapping a spot or reviewing needs the full map
  if (document.body.classList.contains('storehome') !== home) { document.body.classList.toggle('storehome', home); requestAnimationFrame(() => { window.dispatchEvent(new Event('resize')); if (state.map) fit(); }); }
}
function renderProgress() {
  const b = state.build; if (!b) return;
  const bar = $('#buildBar'), ph = $('#buildPhase');
  if (bar) bar.style.width = Math.round(b.pct) + '%';
  if (ph) ph.textContent = b.phase;
}

// ---------- map setup: one step per screen ----------
// On a phone the map fills the screen and each step sits in a short deck under it: a line of what to do, the step's
// own buttons, and a Back / Next bar that never scrolls away. Lists and rarely used tools open on demand.
const ALL_STEPS = [['map', 'Screenshots'], ['fill', 'Fill in'], ['codes', 'Aisle labels'], ['backs', 'Even aisles'], ['doors', 'Doors'], ['displays', 'Displays'], ['sections', 'Sections'], ['save', 'Finish']];
// A Sam's Club map labels every section and both sides of every row, so it has no even aisles to check, no displays
// to paint and no section 1 ends to find
const stepList = () => isSams() ? ALL_STEPS.filter(s => !['backs', 'displays', 'sections'].includes(s[0])) : ALL_STEPS;
function deckHead(title, status, help) {
  const steps = stepList(), k = steps.findIndex(s => s[0] === state.step);
  return el('div', { cls: 'deckhead' },
    el('div', { cls: 'grow' }, el('span', { cls: 'stepof', text: `Step ${k + 1} of ${steps.length}` }), el('h2', { text: title })),
    status ? el('span', { cls: 'deckstat', text: status }) : null,
    help ? el('button', { cls: 'helpq', 'aria-label': 'Help with this step', text: '?', on: { click: () => openHelp(help) } }) : null);
}
function deckFoot(next, opts = {}) {
  const steps = stepList(), k = steps.findIndex(s => s[0] === state.step), prev = steps[k - 1], nx = steps[k + 1];
  return el('div', { cls: 'deckfoot' },
    prev ? el('button', { cls: 'btn alt', 'aria-label': 'Back to ' + prev[1], text: '←', on: { click: () => go(prev[0]) } }) : el('button', { cls: 'btn alt', text: 'Maps', on: { click: () => { flushSave(); state.editing = false; setTab('maps'); } } }),
    next || (nx ? el('button', { cls: 'btn go grow', text: (opts.label || 'Looks good, next') + ': ' + nx[1] + ' →', disabled: opts.disabled ? true : undefined, on: { click: () => go(nx[0]) } }) : null));
}
const more = (label, ...kids) => el('details', { cls: 'more' }, el('summary', { text: label }), el('div', { cls: 'morebody' }, ...kids.filter(Boolean)));
const shotPicker = (text, cls = 'btn') => el('label', { cls: cls + ' file' }, text, el('input', { type: 'file', accept: 'image/*', multiple: true, 'aria-label': 'Choose screenshots', on: { change: e => { addShots([...e.target.files]); e.target.value = ''; } } }));

function panelMap() {
  const b = state.build;
  if (b && b.running) return [deckHead('Building the map', '', 'setup'),
    el('div', { cls: 'bar' }, el('i', { id: 'buildBar', style: `width:${b.pct}%` })), el('b', { id: 'buildPhase', text: b.phase || 'Starting' }),
    el('p', { cls: 'note', text: 'Reading your screenshots on this phone. It takes a minute or two; keep this screen open.' })];
  const out = [deckHead('Screenshots', state.shots.length ? `${state.shots.length} added` : '', 'mapshots')];
  if (b && b.error) out.push(el('div', { cls: 'card warn' }, el('b', { text: "The map didn't build" }), el('p', { text: b.error })));
  const built = state.map && b && b.done;
  if (built) {
    if (b.sams) out.push(el('p', { cls: 'facts' }, el('b', { text: `${b.placed} of ${b.total}` }), ' screenshots lined up · ', el('b', { text: String(b.codes) }), ' section labels in ', el('b', { text: String(Object.keys(samsLabels().by).length) }), " aisles · Sam's Club map"));
    else out.push(el('p', { cls: 'facts' }, el('b', { text: `${b.placed} of ${b.total}` }), ' screenshots lined up · ', el('b', { text: String(b.codes) }), ' aisle labels found · ', el('b', { text: String(state.marks.review.length) }), ' to place by hand'));
    if (b.cuts && b.cuts.length && !b.cutsOk) {
      const where = [...new Set(b.cuts.map(c => c.where))], said = where.length > 1 ? where.slice(0, -1).join(', ') + ' and ' + where[where.length - 1] : where[0];
      out.push(el('div', { cls: 'card warn' },
        el('p', {}, el('b', { text: `Part of the store may be missing at the ${said}` }), ' (outlined in red). If your screenshots cover the whole store, tap Looks good.'),
        el('div', { cls: 'row' }, el('button', { cls: 'btn alt small', text: 'Show me', on: { click: () => { const r = b.cuts[0].r; centerOn((r[0] + r[2]) / 2, (r[1] + r[3]) / 2, Math.max(0.25, Math.min(0.6, state.view.s))); } } }),
          shotPicker('Add a screenshot', 'btn alt small'))));
    }
    if (state.shots.length > b.total) out.push(el('div', { cls: 'row' }, el('span', { cls: 'grow note', text: `${state.shots.length - b.total} new screenshot${state.shots.length - b.total === 1 ? '' : 's'} added.` }),
      el('button', { cls: 'btn small', text: 'Build again', on: { click: () => hasMarks() ? confirmRebuild() : buildMap() } })));
    const notes = [];
    if (b.unplaced.length) notes.push(`Left out: screenshot ${b.unplaced.join(', ')}. It shared too few aisle labels with the others. A zoomed-out overview is meant to be left out; for a zoomed-in shot, retake it with more overlap.`);
    if (b.flagged.length) notes.push(`Check screenshot ${b.flagged.join(', ')}: its overlap doesn't match its neighbours perfectly.`);
    if (b.pinned) notes.push(`The blue item pin was painted out of ${b.pinned} screenshot${b.pinned === 1 ? '' : 's'}.`);
    if (b.buttons) notes.push(`${b.buttons} leftover zoom button${b.buttons === 1 ? ' was' : 's were'} painted out.`);
    if (b.tidied) notes.push(`${b.tidied} label${b.tidied === 1 ? '' : 's'} that sat well away from the rest of ${b.tidied === 1 ? 'its' : 'their'} aisle ${b.tidied === 1 ? 'was' : 'were'} left off as misread.`);
    out.push(more('Details, or start over', ...notes.map(t => el('p', { cls: 'note', text: t })),
      el('p', { cls: 'note', text: 'To start over, choose a new set of screenshots and build again. Your marks on this map start over too.' }), shotPicker('Choose new screenshots', 'btn alt')));
    out.push(deckFoot(el('button', { cls: 'btn go grow', text: 'Looks good, next: Codes \u2192', on: { click: () => { b.cutsOk = true; go('codes'); } } })));
    return out;
  }
  if (state.map) {
    out.push(el('p', { cls: 'facts' }, el('b', { text: String(state.marks.codes.length) }), isSams() ? " section labels on this Sam's Club map." : ' aisle labels found on this map.'),
      more('Rebuild from new screenshots', el('p', { cls: 'note', text: 'Your marks on this map start over.' }), shotPicker('Choose screenshots', 'btn alt')));
    if (state.shots.length) out.push(el('div', { cls: 'row' }, el('span', { cls: 'grow note', text: `${state.shots.length} screenshots ready.` }), el('button', { cls: 'btn small', text: 'Build again', on: { click: () => hasMarks() ? confirmRebuild() : buildMap() } })));
    out.push(deckFoot());
    return out;
  }
  if (!state.shots.length) {
    out.push(el('p', { text: "Screenshot the store map, zoomed in so the aisle labels are easy to read: the Walmart app's store map, or for a Sam's Club the map in Spark's Find Item. Work across in rows, overlapping each shot by about a third." }),
      deckFoot(el('div', { cls: 'grow row' }, shotPicker('Choose screenshots', 'btn go grow'), el('button', { cls: 'btn alt', text: 'How?', on: { click: () => openHelp('mapshots') } }))));
    return out;
  }
  const strip = el('div', { cls: 'thumbs' }, ...state.shots.map((s, k) => el('img', { src: s.thumb, alt: `Screenshot ${k + 1}`, cls: s.bad ? 'bad' : '' })));
  out.push(strip, el('div', { cls: 'row' }, shotPicker('Add more', 'btn alt small'), el('button', { cls: 'btn alt small', text: 'Clear', on: { click: () => { state.shots = []; renderPanel(); } } })));
  out.push(more('Map area in each screenshot', ...cropTools()));
  out.push(deckFoot(el('button', { cls: 'btn go grow', text: 'Build the map', on: { click: () => buildMap() } })));
  return out;
}
function cropTools() {
  const s0 = state.shots[0], c = state.crop, autoOk = c.auto && s0.auto;
  const b0 = bandRect(s0), pct = (v, of) => (v / of * 100).toFixed(2) + '%';
  const crop = el('div', { cls: 'crop' }, el('img', { src: s0.thumb, alt: 'First screenshot' }),
    el('div', { cls: 'band', style: `left:${pct(b0.x, s0.w)};top:${pct(b0.y, s0.h)};width:${pct(b0.w, s0.w)};height:${pct(b0.h, s0.h)}` }),
    ...maskRects(s0).map(m => el('div', { cls: 'mask', style: `left:${pct(b0.x + m.x0, s0.w)};top:${pct(b0.y + m.y0, s0.h)};width:${pct(m.x1 - m.x0, s0.w)};height:${pct(m.y1 - m.y0, s0.h)}` })));
  const slider = (label, key, min, max) => el('label', { cls: 'sl' }, `${label}: ${(c[key] * 100).toFixed(1)}%`,
    el('input', { type: 'range', min, max, step: 0.1, value: (c[key] * 100).toFixed(1), on: { input: e => { c[key] = +e.target.value / 100; renderPanel(); } } }));
  const note = autoOk ? 'Found from what moves between your screenshots: the red box is the map, dark boxes cover buttons that sit on top of it.'
    : c.auto ? 'Add at least two screenshots from the same phone to find the map area automatically. Until then the box below is used.'
    : 'Set by hand. The red band is the map; the dark box covers the zoom buttons.';
  return [el('div', { cls: 'row', style: 'align-items:flex-start' }, crop,
    el('div', { style: 'flex:1;display:flex;flex-direction:column;gap:8px;min-width:150px' },
      el('p', { cls: 'note', text: note }),
      el('label', { cls: 'row', style: 'font-size:14px' }, el('input', { type: 'checkbox', checked: !c.auto, on: { change: e => { c.auto = !e.target.checked; renderPanel(); } } }), 'Set it by hand'),
      ...(autoOk ? [] : [slider('Map starts', 'top', 3, 50), slider('Map ends', 'bottom', 50, 99),
        el('label', { cls: 'row', style: 'font-size:14px' }, el('input', { type: 'checkbox', checked: c.maskOn, on: { change: e => { c.maskOn = e.target.checked; renderPanel(); } } }), 'Cover the zoom buttons')])))];
}

function panelCodes() {
  const m = state.marks, partly = m.codes.filter(r => r.st === 'p'), sams = isSams();
  const codeOk = v => sams ? SAMS_RE.test(v) || /^[A-Z]{1,4}\d{1,3}$/.test(v) : /^[A-Z]{1,3}\d{1,3}$/.test(v), codeHint = sams ? 'Labels look like F8-3, or F8 for a whole aisle' : 'Codes look like A13 or AP11';
  const out = [deckHead(sams ? 'Section labels' : 'Aisle labels', `${m.codes.length} found`, 'labels')];
  const sc = state.sel.code && codeOf(state.sel.code);
  if (sc) {
    const nameIn = el('input', { type: 'text', value: sc.c, 'aria-label': 'Rename code', autocapitalize: 'characters', size: 5 });
    out.push(el('div', { cls: 'card tight' },
      el('div', { cls: 'row' }, el('b', { text: sc.c, style: 'font-size:20px' }), el('span', { cls: 'tag', text: STATUS[sc.st] || sc.st }), el('span', { cls: 'grow' }),
        el('button', { cls: 'btn alt small', 'aria-label': 'Close', text: '×', on: { click: () => { state.sel.code = null; renderPanel(); draw(); } } })),
      el('div', { cls: 'row' },
        sc.st === 'p' ? el('button', { cls: 'btn small', text: 'Looks right', on: { click: () => { pushUndo(); sc.st = 'u'; const nx = m.codes.find(r => r.st === 'p'); state.sel.code = nx ? nx.c : null; if (nx) centerOn(nx.x, nx.y, Math.max(state.view.s, 0.9)); afterChange(); } } }) : null,
        el('button', { cls: 'btn alt small', text: 'Move', on: { click: () => setMode('place', { place: sc.c, queue: false }) } }),
        sams ? null : el('button', { cls: 'btn alt small', text: 'Draw its shelf', on: { click: () => setMode('shelfbox', { fixCode: sc.c }) } }),
        el('button', { cls: 'btn danger small', text: 'Delete', on: { click: () => { pushUndo(); m.codes = m.codes.filter(r => r !== sc); state.sel.code = null; afterChange(); } } })),
      more('Rename', el('div', { cls: 'row' }, nameIn, el('button', { cls: 'btn alt small', text: 'Rename', on: { click: () => {
        const v = nameIn.value.trim().toUpperCase();
        if (!codeOk(v)) { flash(codeHint); return; }
        if (v !== sc.c && codeOf(v)) { flash(`${v} is already on the map`); return; }
        pushUndo(); sc.c = v; m.review = m.review.filter(x => x !== v); state.sel.code = v; afterChange();
      } } })))));
  }
  if (m.review.length || partly.length) out.push(
    el('p', {}, m.review.length ? el('b', { text: `${m.review.length} to place` }) : null, m.review.length && partly.length ? ', ' : '', partly.length ? el('b', { text: `${partly.length} to check` }) : null,
      m.review.length ? '. The reader missed these: tap Place, then the label on the map. Skip any you never shop.' : '. Only part of these labels was read: check each dot sits on its label.'),
    el('div', { cls: 'row' },
      m.review.length ? el('button', { cls: 'btn' + (state.mode === 'place' ? ' on' : ''), text: state.mode === 'place' ? `Placing ${state.sel.place || ''}` : `Place ${m.review[0]}`, on: { click: () => setMode('place', { place: m.review[0], queue: true }) } }) : null,
      partly.length ? el('button', { cls: 'btn alt', text: `Check ${partly[0].c}`, on: { click: () => { const r = partly[0]; state.sel.code = r.c; centerOn(r.x, r.y, Math.max(state.view.s, 0.9)); renderPanel(); } } }) : null));
  if (sams && !sc) {
    const L = samsLabels(), aisles = Object.keys(L.by).length;
    out.push(el('p', {}, el('b', { text: `${m.codes.length} section labels in ${aisles} aisles.` }), ' A section between two labels that were read is placed between them, so not every label needs reading. Each label read from the screenshots has a red dot on it; blue dots are ones you placed. Tap a dot to move, rename or delete it.'));
  } else if (!m.review.length && !partly.length && !sc && !state.sel.unlOn) out.push(el('p', { text: 'Every aisle label the app read from your screenshots, like A13, now has a red dot on top of it. So you can see at a glance which aisles were found, and a shelf with no dot is one whose label was missed. Blue dots are labels you placed yourself. Tap a dot to move, rename or delete it. Walmart only prints odd aisle numbers on its map (A1, A3, A5); the next step deals with the even ones.' }));
  const unl = !m.review.length && !sc ? unlList() : [];
  if (unl.length || state.sel.unlOn) {
    const n = unl.length, i = state.sel.unl;
    const dismiss = keys => { pushUndo(); m.notAisles = [...(m.notAisles || []), ...keys]; state.sel.unl = null; afterChange(); };
    if (!n) { state.sel.unlOn = false; state.sel.unl = null; }
    else if (!state.sel.unlOn) out.push(el('div', { cls: 'todo' },
      el('p', {}, el('b', { text: `${n} long shel${n === 1 ? 'f has' : 'ves have'} no aisle label.` }), " Some may be aisles whose label the app couldn't read, like the last one in a row. Others are just counters or fixtures."),
      el('button', { cls: 'btn alt', text: 'Show them on the map', on: { click: () => { state.sel.unlOn = true; state.sel.unl = null; renderPanel(); fit(); } } })));
    else if (i == null || !unl[i]) out.push(el('div', { cls: 'card tight current' },
      el('p', { text: `${n} shel${n === 1 ? 'f' : 'ves'} with no aisle label ${n === 1 ? 'is' : 'are'} boxed in red. Tap one that's an aisle and type its number.` }),
      el('div', { cls: 'row' }, el('button', { cls: 'btn small', text: 'One by one', on: { click: () => { state.sel.unl = 0; showRect(unl[0].r, 0.5); renderPanel(); } } }),
        el('button', { cls: 'btn alt small', text: 'None are aisles', on: { click: () => dismiss(unl.map(c => c.key)) } }),
        el('button', { cls: 'btn alt small', text: 'Hide', on: { click: () => { state.sel.unlOn = false; renderPanel(); draw(); } } }))));
    else {
      const c = unl[i], nameIn = el('input', { type: 'text', placeholder: 'Its aisle, like A29', 'aria-label': 'Aisle label for this shelf', autocapitalize: 'characters', size: 10, value: c.sug || '' });
      const next = () => { state.sel.unl = i + 1 < n ? i + 1 : null; if (state.sel.unl != null) showRect(unl[state.sel.unl].r, 0.5); renderPanel(); draw(); };
      const add = () => {
        const v = nameIn.value.trim().toUpperCase();
        if (!/^[A-Z]{1,3}\d{1,3}$/.test(v)) { flash('Codes look like A13 or AP11'); return; }
        const k = num(v), odd = pre(v) + (k % 2 ? k : k - 1), code = k % 2 === 0 && codeOf(odd) ? v : odd;   // the odd one is elsewhere: this is its own shelf
        if (codeOf(code)) { flash(`${code} is already on the map`); return; }
        if (c.sug && code === c.sug) {                    // the stretch of wall found between its neighbours is its shelf
          pushUndo(); m.shelfFix = { ...(m.shelfFix || {}), [code]: c.r.map(Math.round) };
          addCodeAt(code, c.end);
        } else addCodeAt(code, { x: (c.r[0] + c.r[2]) / 2, y: (c.r[1] + c.r[3]) / 2 });
        if (code === v && k % 2 === 0) m.backs = { ...(m.backs || {}), [code]: 'own' };
        flash(code === v && k % 2 === 0 ? `${code} added as its own shelf (not the back of ${odd})` : `${code} added${code !== v ? ` (${v} is its back)` : ''}`);
        const left = unlList(); state.sel.unl = left.length ? Math.min(i, left.length - 1) : null; if (state.sel.unl != null) showRect(left[state.sel.unl].r, 0.5);
        afterChange();
      };
      nameIn.addEventListener('keydown', e => { if (e.key === 'Enter') add(); });
      if (state.sel.shownUnl !== c.key) { state.sel.shownUnl = c.key; requestAnimationFrame(() => showRect(c.r, 0.5)); }
      out.push(el('div', { cls: 'card tight current' },
        el('p', {}, el('b', { text: `Shelf ${i + 1} of ${n} with no label.` }), c.sug ? ` Probably ${c.sug}: shelving along the wall between ${c.between[0]} and ${c.between[1]}. A wall has no back, so ${c.sug} would be its own shelf here, not the back of ${c.between[0]}. Check it, then tap Add.` : ' If it is an aisle, type its code.'),
        el('div', { cls: 'row' }, nameIn, el('button', { cls: 'btn small', text: 'Add', on: { click: add } })),
        el('div', { cls: 'links' },
          el('button', { cls: 'linkbtn', text: 'Not an aisle', on: { click: () => { const k = c.key; pushUndo(); m.notAisles = [...(m.notAisles || []), k]; afterChange(); const left = unlList(); state.sel.unl = left.length ? Math.min(i, left.length - 1) : null; if (state.sel.unl != null) showRect(left[state.sel.unl].r, 0.5); renderPanel(); draw(); } } }),
          el('button', { cls: 'linkbtn', text: 'Skip', on: { click: next } }),
          el('button', { cls: 'linkbtn', text: 'The rest aren\'t aisles', on: { click: () => dismiss(unl.slice(i).map(x => x.key)) } }))));
    }
  }
  const quickIn = el('input', { type: 'text', placeholder: sams ? 'Missing aisle, like H1' : 'Missing aisle, like A33', 'aria-label': 'Missing aisle', autocapitalize: 'characters', size: 12 });
  const addQuick = () => {
    const v = quickIn.value.trim().toUpperCase();
    if (!codeOk(v)) { flash(codeHint); return; }
    if (sams) { if (codeOf(v)) { flash(`${v} is already on the map`); const r = codeOf(v); centerOn(r.x, r.y, Math.max(state.view.s, 0.9)); } else setMode('place', { place: v, queue: false }); return; }
    const n = num(v), odd = pre(v) + (n % 2 ? n : n - 1), c = n % 2 === 0 && codeOf(odd) ? v : odd;    // an even aisle whose odd one is placed: its own shelf, like a wall
    if (codeOf(c)) { flash(`${c} is already on the map`); const r = codeOf(c); centerOn(r.x, r.y, Math.max(state.view.s, 0.9)); return; }
    setMode('place', { place: c, queue: false });
  };
  quickIn.addEventListener('keydown', e => { if (e.key === 'Enter') addQuick(); });
  if (!sc && !m.review.length && !partly.length && !state.sel.unlOn) out.push(el('div', { cls: 'row' }, quickIn, el('button', { cls: 'btn alt small', text: 'Add and place', on: { click: addQuick } })));
  const find = el('input', { type: 'text', placeholder: sams ? 'Like F8-3 or F8' : 'Like A13', 'aria-label': 'Find a code', autocapitalize: 'characters', size: 8 });
  const doFind = () => { let c = find.value.trim().toUpperCase(), r = codeOf(c); if (!r && sams) { r = m.codes.find(x => aisleOf(x.c) === c); if (r) c = r.c; } if (r) { state.sel.code = c; centerOn(r.x, r.y, Math.max(state.view.s, 0.9)); renderPanel(); } else flash(c ? `${c} isn't on the map yet` : 'Type a code'); };
  find.addEventListener('keydown', e => { if (e.key === 'Enter') doFind(); });
  const addIn = el('input', { type: 'text', placeholder: sams ? 'Like F8-3' : 'Like Y11', 'aria-label': 'New code', autocapitalize: 'characters', size: 8 });
  const lists = [];
  if (m.review.length) {
    const list = el('div', { cls: 'chips' });
    for (const c of m.review) list.append(el('button', { cls: 'chip', 'aria-pressed': String(state.sel.place === c), text: c, on: { click: () => setMode('place', { place: c, queue: false }) } }));
    list.append(el('button', { cls: 'chip', text: 'Clear this list', on: { click: () => { pushUndo(); m.review = []; afterChange(); } } }));
    lists.push(el('b', { text: 'To place' }), list);
  }
  if (partly.length) {
    const list = el('div', { cls: 'chips' });
    for (const r of partly) list.append(el('button', { cls: 'chip', text: r.c, on: { click: () => { state.sel.code = r.c; centerOn(r.x, r.y, Math.max(state.view.s, 0.9)); renderPanel(); } } }));
    lists.push(el('b', { text: 'To check' }), list);
  }
  out.push(more('Find, add or list aisle labels',
    el('div', { cls: 'row' }, find, el('button', { cls: 'btn alt small', text: 'Find', on: { click: doFind } })),
    el('div', { cls: 'row' }, addIn, el('button', { cls: 'btn alt small', text: 'Add and place', on: { click: () => {
      const v = addIn.value.trim().toUpperCase();
      if (!codeOk(v)) { flash(codeHint); return; }
      setMode('place', { place: v, queue: false });
    } } })),
    ...lists,
    el('p', { cls: 'note', text: sams ? "A Sam's Club map labels every section, so F8-3 is aisle F8, section 3. For an aisle the screenshots didn't reach, add its code alone (like H1) and tap where it is: its items go there until its labels are on the map. The Dots button by the map hides the dots so you can read the labels under them." : 'The map labels only odd numbers. An even code is the back of the shelf one lower, so J4 is the back of J3. The Dots button by the map hides the dots so you can read the labels under them.' })));
  out.push(deckFoot(null, { label: m.review.length || partly.length ? 'Next' : 'Looks good, next' }));
  return out;
}

function panelDoors() {
  const m = state.marks, n = m.doors.length;
  const out = [deckHead('Doors', n ? `${n} marked` : '', 'setup'),
    el('p', { text: 'Tap each entrance on the map, every one you might walk in through. Routes start and end at these doors. Tap a door again to remove it.' })];
  if (n) out.push(el('div', { cls: 'chips' }, ...m.doors.map(([x, y], i) => el('button', { cls: 'chip', text: `Door ${i + 1}`, on: { click: () => centerOn(x, y, Math.max(state.view.s, 0.6)) } }))));
  else out.push(el('p', { cls: 'note bad', text: 'No doors yet. The door icons along the store front are the entrances.' }));
  if (state.mode !== 'door') out.push(el('div', { cls: 'row' }, el('button', { cls: 'btn alt', text: 'Mark doors', on: { click: () => setMode('door') } })));
  if (!isSams()) {
    const names = checkNames(), H = m.checkHours || [];
    const setH = (k, h) => { pushUndo(); m.checkHours = m.checkouts.map((_, j) => j === k ? h : H[j] || { always: true }); afterChange(); };
    out.push(el('h4', { text: 'Self-checkout (optional)' }),
      el('p', { cls: 'note', text: "Box each self-checkout area. The route then plans the walk out past an open one and picks the doors to suit, without telling you which to use. If an area closes early or late, give its hours; they're checked against when you'll reach checkout." }),
      ...m.checkouts.map((r0, k) => { const h = H[k] || { always: true }, t = (key, val) => el('input', { type: 'time', value: val, 'aria-label': `${names[k]} ${key === 'open' ? 'opens' : 'closes'}`, on: { change: e => setH(k, { always: false, open: key === 'open' ? e.target.value : h.open || '07:00', close: key === 'close' ? e.target.value : h.close || '22:00' }) } });
        return el('div', { cls: 'checkrow2' }, el('button', { cls: 'linkbtn', text: names[k], on: { click: () => showRect(r0, 0.6) } }),
          el('div', { cls: 'chips' }, el('button', { cls: 'chip', 'aria-pressed': String(!!h.always), text: 'Always open', on: { click: () => setH(k, { always: true }) } }),
            el('button', { cls: 'chip', 'aria-pressed': String(!h.always), text: 'Set hours', on: { click: () => { if (h.always) setH(k, { always: false, open: '07:00', close: '22:00' }); } } })),
          h.always ? null : el('span', { cls: 'hours' }, t('open', h.open), ' to ', t('close', h.close)),
          el('button', { cls: 'linkbtn', text: 'Remove', on: { click: () => { pushUndo(); m.checkouts.splice(k, 1); m.checkHours = H.filter((_, j) => j !== k); afterChange(); } } })); }),
      el('div', { cls: 'row' }, el('button', { cls: 'btn alt small' + (state.mode === 'checkbox' ? ' on' : ''), text: state.mode === 'checkbox' ? 'Drag a box on the map' : m.checkouts.length ? 'Box another area' : 'Box a self-checkout area', on: { click: () => setMode(state.mode === 'checkbox' ? 'pan' : 'checkbox') } })));
  }
  const sc = (m.scales || []).length;
  out.push(el('h4', { text: 'Produce scales (optional)' }),
    el('p', { cls: 'note', text: "Tap each scale in produce. Items priced by the pound are picked up first and weighed together, so the route plans one trip to a scale after the last of them." }),
    sc ? el('div', { cls: 'chips' }, ...m.scales.map(([x, y], i) => el('button', { cls: 'chip', text: `Scale ${i + 1}`, on: { click: () => centerOn(x, y, Math.max(state.view.s, 0.6)) } }))) : null,
    el('div', { cls: 'row' }, el('button', { cls: 'btn alt small' + (state.mode === 'scale' ? ' on' : ''), text: state.mode === 'scale' ? 'Done with scales' : sc ? 'Tap more scales' : 'Mark the scales', on: { click: () => setMode(state.mode === 'scale' ? 'door' : 'scale') } })));
  out.push(deckFoot(null, { label: n ? 'Looks good, next' : 'Next' }));
  return out;
}

// The typical step from one shelf to the next: the yardstick for spacing sections and for "long enough to ask about"
// Map pixels per foot. Walmart aisles are about 11.5 feet apart. A Sam's Club section box is about 8 feet of racking:
// its boxes are twice as wide as deep, and a rack is about 4 feet deep.
function pxPerFoot() {
  if (isSams()) {
    const steps = [];
    for (const list of Object.values(samsLabels().by)) for (let i = 1; i < list.length; i++) if (list[i].k - list[i - 1].k === 1) steps.push(Math.hypot(list[i].x - list[i - 1].x, list[i].y - list[i - 1].y));
    if (steps.length) return median(steps) / 8;
  }
  return shelfPitch() / 11.5;
}
function shelfPitch() {
  const steps = [];
  for (const b of state.marks.blocks) if (b.shelves && (b.axis === 'h' || b.axis === 'v')) {
    const cs = b.codes.filter(c => b.shelves[c]);
    for (let i = 1; i < cs.length; i++) { const r1 = b.shelves[cs[i - 1]], r2 = b.shelves[cs[i]]; steps.push(b.axis === 'h' ? Math.abs((r1[1] + r1[3]) - (r2[1] + r2[3])) / 2 : Math.abs((r1[0] + r1[2]) - (r2[0] + r2[2])) / 2); }
  }
  steps.sort((a, b) => a - b);
  return steps.length ? steps[steps.length >> 1] : 80;
}
// Walmart shelf sections are 4 feet wide, and full-length aisles sit about 11.5 feet apart centre to centre (a 4-foot
// double-sided shelf plus a 7 to 8 foot aisle), so one section is about 0.35 of the step between neighbouring long shelves.
// Checked against the app's own item pin: Logan A14 section 10 sits 63% along from the section 1 end, about 15 sections.
// Departments space their aisles differently, so a group with its own neighbours is measured on its own.
function groupSteps(b) {
  const cs = b.codes.filter(c => b.shelves && b.shelves[c]), out = [];
  for (let i = 1; i < cs.length; i++) { const r1 = b.shelves[cs[i - 1]], r2 = b.shelves[cs[i]]; out.push(b.axis === 'h' ? Math.abs((r1[1] + r1[3]) - (r2[1] + r2[3])) / 2 : Math.abs((r1[0] + r1[2]) - (r2[0] + r2[2])) / 2); }
  return out.sort((a, c) => a - c);
}
function sectionPx(b) {
  if (b && (b.axis === 'h' || b.axis === 'v') && b.codes.length >= 3) { const st = groupSteps(b); if (st.length >= 2) return Math.max(6, 0.35 * st[st.length >> 1]); }
  const steps = [];
  for (const b of state.marks.blocks) if (b.shelves && (b.axis === 'h' || b.axis === 'v') && b.codes.length >= 4) {
    const cs = b.codes.filter(c => b.shelves[c]);
    for (let i = 1; i < cs.length; i++) { const r1 = b.shelves[cs[i - 1]], r2 = b.shelves[cs[i]]; steps.push(b.axis === 'h' ? Math.abs((r1[1] + r1[3]) - (r2[1] + r2[3])) / 2 : Math.abs((r1[0] + r1[2]) - (r2[0] + r2[2])) / 2); }
  }
  steps.sort((a, b) => a - b);
  return Math.max(6, 0.35 * (steps.length ? steps[steps.length >> 1] : shelfPitch()));
}

// ---------- sections per aisle ----------
// An aisle's section count is the number you counted if you entered one, otherwise its length over one section's width.
// With learning on, the highest section seen in an order raises it, counted or not, and never lowers it. Sections 100
// and up are end caps and never count; nor do sections the reader wasn't sure of. A jump past half again what the aisle
// should hold waits for a second order to confirm it, so one misread (9 read as 90) can't stretch an aisle.
const SEC_JUMP = 1.5;
// The map labels odd numbers, and an even aisle is normally the back of the odd shelf before it (J4 is the back of J3).
// A wall has no back, though: an even aisle that was given its own shelf (Logan's meat wall, A32) is a shelf of its own.
const ownShelf = code => num(code) % 2 === 0 && state.marks.blocks.some(b => b.shelves && b.shelves[code]);
const shelfOf = code => { const p = pre(code), n = num(code); return !p || isNaN(n) ? '' : n % 2 === 0 && ownShelf(code) ? code : p + (n % 2 ? n : n - 1); };
function secCountFor(shelf, b, len) {
  const m = state.marks, est = Math.max(2, Math.round(len / sectionPx(b))), manual = (m.secCount || {})[shelf] || 0;
  return Math.max(manual || est, settings.learnSections ? (m.secSeen || {})[shelf] || 0 : 0);
}
function secInfo(shelf) {                       // everything the Sections dialog shows for one shelf
  const m = state.marks, b = m.blocks.find(x => x.codes.includes(shelf)), r = b && b.shelves && b.shelves[shelf];
  if (!r || !(b.axis === 'h' || b.axis === 'v' || b.start)) return null;
  const H = b.axis === 'h' || (b.axis !== 'v' && (b.start === 'left' || b.start === 'right')), len = H ? r[2] - r[0] : r[3] - r[1];
  const est = Math.max(2, Math.round(len / sectionPx(b))), manual = (m.secCount || {})[shelf] || 0, seen = (m.secSeen || {})[shelf] || 0;
  return { b, est, manual, seen, pending: (m.secPending || {})[shelf] || null, count: secCountFor(shelf, b, len) };
}
// How many sections each display of a painted kind has: the most any order has shown (kept as the map learns), raised
// by this order. A display no order has shown yet gets the typical count of the others, or 1 if none is known.
function displayCounts(p, dispSec = {}) {
  const seen = settings.learnSections ? state.marks.secSeen || {} : {}, n = {};
  for (const [k, v] of Object.entries(seen)) if (pre(k) === p && !isNaN(num(k))) n[num(k)] = v;
  for (const [k, v] of Object.entries(dispSec)) if (pre(k) === p && !isNaN(num(k))) n[num(k)] = Math.max(n[num(k)] || 0, v);
  const known = Object.values(n).filter(v => v > 0), typical = known.length ? Math.round(median(known)) : 1;
  return k => n[k] || typical;
}
function learnSections(items) {
  if (!settings.learnSections || !state.map || isSams()) return;     // Sam's Club labels every section, so there's nothing to learn
  const m = state.marks, order = state.order.log ? state.order.log.id : '', top = {}, evenTop = {};
  let changed = false;
  for (const it of items) {
    if (it.check || !(it.sec >= 1 && it.sec < 100)) continue;
    const code = fixCode(it.code); if (!validCode(code)) continue;
    const sh = shelfOf(code);
    if (zoneKey(code) && !secInfo(sh)) {                             // a display in an area you painted: count its sections
      if (it.sec > ((m.secSeen || {})[code] || 0)) { m.secSeen = { ...(m.secSeen || {}), [code]: it.sec }; logEvent('learn', { what: `${code}: now ${it.sec} sections` }); changed = true; }
      continue;
    }
    if (!sh) continue;
    if (sh !== code && num(code) % 2 === 0) { (evenTop[sh] = evenTop[sh] || {})[code] = Math.max((evenTop[sh] || {})[code] || 0, it.sec); continue; }
    top[sh] = Math.max(top[sh] || 0, it.sec);
  }
  for (const [sh, byCode] of Object.entries(evenTop)) {           // the back of an odd shelf: learn from it only if it fits
    const info = secInfo(sh); if (!info) continue;
    for (const n of Object.values(byCode)) if (n <= SEC_JUMP * Math.max(info.count, top[sh] || 0)) top[sh] = Math.max(top[sh] || 0, n);
  }
  for (const [sh, n] of Object.entries(top)) {
    const info = secInfo(sh); if (!info || n <= info.count) continue;
    const pend = (m.secPending || {})[sh];
    if (n <= SEC_JUMP * info.count || (pend && pend.order !== order && Math.abs(pend.n - n) <= Math.max(2, 0.15 * n))) {
      const v = pend && pend.order !== order && n > SEC_JUMP * info.count ? Math.max(pend.n, n) : n;
      m.secSeen = { ...(m.secSeen || {}), [sh]: v };
      if (pend && pend.n <= v) { m.secPending = { ...m.secPending }; delete m.secPending[sh]; }
      logEvent('learn', { what: `${sh}: now ${v} sections` }); changed = true;
    } else if (!pend || pend.n !== n) {
      m.secPending = { ...(m.secPending || {}), [sh]: { n, order, t: Date.now() } };
      logEvent('learn', { what: `${sh}: section ${n} is a big jump from ${info.count}; waiting for another order` }); changed = true;
    }
  }
  if (changed) scheduleSave();
}
function secDialog(blocks, title) {
  const m = state.marks, body = $('#dialogBody'), dlg = $('#dialog'), inputs = [];
  const close = () => { dlg.classList.remove('on'); body.classList.remove('big'); };
  const rows = [];
  const askMin = ASK_LEN * shelfPitch();
  for (const b of blocks) {
    if ((!b.start && groupLen(b) < askMin) || isTable(b.prefix)) continue;      // small fixtures and tables: counts don't apply
    const shelves = b.codes.filter(c => shelfOf(c) === c && secInfo(c));
    if (!shelves.length) continue;
    rows.push(el('b', { cls: 'secgroup', text: shelves.length === 1 ? shelves[0] : `${shelves[0]} to ${shelves[shelves.length - 1]}` }));
    for (const c of shelves) {
      const i = secInfo(c), back = num(c) % 2 ? pre(c) + (num(c) + 1) : '';
      const inp = el('input', { cls: 'in sec', type: 'number', inputmode: 'numeric', min: 1, max: 99, value: i.manual || '', placeholder: String(i.est), 'aria-label': `Sections in ${c}` });
      inputs.push([c, inp]);
      const now = i.manual ? `Counted ${i.manual}${i.count > i.manual ? `; an order showed ${i.count}, so ${i.count} is used` : ''}`
        : i.count > i.est ? `Using ${i.count}, seen in an order (map estimate ${i.est})` : `Map estimate ${i.est}`;
      rows.push(el('div', { cls: 'secrow' }, el('span', { cls: 'grow' }, el('b', { text: back ? `${c} / ${back}` : `${c} (its own shelf)` }), el('span', { cls: 'note', text: now })), inp,
        i.seen ? el('button', { cls: 'linkbtn', text: 'Forget learned', on: { click: e => { pushUndo(); m.secSeen = { ...m.secSeen }; delete m.secSeen[c]; afterChange(); e.target.remove(); flash(`${c} no longer uses the learned number`); } } }) : null,
        i.pending ? el('span', { cls: 'pend' }, el('span', { cls: 'note bad', text: `An order showed section ${i.pending.n}, far past ${i.count}. Waiting for another order to confirm it.` }),
          el('button', { cls: 'btn alt small', text: `Use ${i.pending.n}`, on: { click: () => { pushUndo(); m.secSeen = { ...(m.secSeen || {}), [c]: i.pending.n }; m.secPending = { ...m.secPending }; delete m.secPending[c]; afterChange(); secDialog(blocks, title); } } }),
          el('button', { cls: 'btn alt small', text: 'Ignore it', on: { click: () => { pushUndo(); m.secPending = { ...m.secPending }; delete m.secPending[c]; afterChange(); secDialog(blocks, title); } } })) : null));
    }
  }
  body.classList.add('big');
  body.replaceChildren(el('h3', { text: title }),
    el('p', { cls: 'note', text: `Optional. Type how many sections you counted along one side (the yellow shelf tags number them). Empty uses the map's estimate. ${settings.learnSections ? 'An order with a higher section raises a count, even one you typed.' : 'Learning from orders is off in Settings.'}` }),
    ...(rows.length ? rows : [el('p', { text: 'No measured shelves here yet.' })]),
    el('div', { cls: 'row dlgfoot' },
      el('button', { cls: 'btn go', text: 'Save', on: { click: () => {
        pushUndo(); const sc = { ...(m.secCount || {}) };
        for (const [c, inp] of inputs) { const v = Math.round(+inp.value); if (v >= 1 && v < 100) sc[c] = v; else delete sc[c]; }
        m.secCount = sc; close(); afterChange(); flash('Saved');
      } } }),
      el('button', { cls: 'btn alt', text: 'Cancel', on: { click: close } })));
  dlg.classList.add('on'); body.scrollTop = 0;
}
// Fixtures shorter than this many shelf-to-shelf steps (little squares, single pallets, small produce tables) only
// hold a section or two, so they aren't worth a "which end is section 1" answer: their items go to the middle.
const ASK_LEN = 1.5;
function groupLen(b) { const rs = Object.values(b.shelves || {}); return rs.length ? Math.max(...rs.map(r => Math.max(r[2] - r[0], r[3] - r[1]))) : 0; }
// painted display areas that are long and narrow, so display 1 is at one end
function zoneStrips(pitch = shelfPitch()) {
  const z = state.marks.zones, out = [];
  for (const [code, set] of Object.entries(z.cells)) {
    if (!set || !set.size) continue;
    let x0 = Infinity, x1 = -1, y0 = Infinity, y1 = -1;
    for (const k of set) { const [i, j] = k.split(',').map(Number); if (i < x0) x0 = i; if (i > x1) x1 = i; if (j < y0) y0 = j; if (j > y1) y1 = j; }
    const w = (x1 - x0 + 1) * z.cell, h = (y1 - y0 + 1) * z.cell, L = Math.max(w, h);
    if (L >= ASK_LEN * pitch && L >= 2 * Math.min(w, h)) out.push({ code, axis: w >= h ? 'h' : 'v', r: [x0 * z.cell, y0 * z.cell, (x1 + 1) * z.cell, (y1 + 1) * z.cell], len: L });
  }
  return out;
}
// Long shelves on the map that no aisle code claimed: labels the reader never saw (the last aisle of a run, a letter with
// only one or two aisles, a label under a button). Found from the map's own pixels at half size, which is plenty.
function unlabeledShelves() {
  if (!state.map) return [];
  isShelf(0, 0);
  const W = mapPix.w, H = mapPix.h, d = mapPix.d, f = 2, w = Math.floor(W / f), h = Math.floor(H / f), N = w * h;
  const mask = new Uint8Array(N);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let k = 0;
    for (let dy = 0; dy < f; dy++) for (let dx = 0; dx < f; dx++) {
      const p = ((y * f + dy) * W + x * f + dx) * 4, r = d[p], g = d[p + 1], b = d[p + 2], v = (r + g + b) / 3;
      if (v >= 205 && v <= 236 && Math.max(r, g, b) - Math.min(r, g, b) < 12) k++;
    }
    mask[y * w + x] = k >= 2 ? 1 : 0;
  }
  const lab = new Int32Array(N), q = new Int32Array(N), found = [];
  let id = 0;
  for (let i0 = 0; i0 < N; i0++) {
    if (!mask[i0] || lab[i0]) continue;
    id++; let qh = 0, qt = 0, x0 = w, x1 = 0, y0 = h, y1 = 0;
    q[qt++] = i0; lab[i0] = id;
    while (qh < qt) {
      const i = q[qh++], x = i % w, y = (i - x) / w;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (x > 0 && mask[i - 1] && !lab[i - 1]) { lab[i - 1] = id; q[qt++] = i - 1; }
      if (x < w - 1 && mask[i + 1] && !lab[i + 1]) { lab[i + 1] = id; q[qt++] = i + 1; }
      if (y > 0 && mask[i - w] && !lab[i - w]) { lab[i - w] = id; q[qt++] = i - w; }
      if (y < h - 1 && mask[i + w] && !lab[i + w]) { lab[i + w] = id; q[qt++] = i + w; }
    }
    found.push({ r: [x0 * f, y0 * f, (x1 + 1) * f, (y1 + 1) * f], n: qt * f * f });
  }
  const pitch = shelfPitch(), m = state.marks, pad = 0.3 * pitch;
  const claimed = [];
  for (const b of m.blocks) for (const r of Object.values(b.shelves || {})) claimed.push(r);
  for (const r of Object.values(m.shelfFix || {})) claimed.push(r);
  const overlap = (a, b) => Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) * Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  const no = (m.notAisles || []).map(k => k.split(',').map(Number));
  const out = [];
  for (const c of found) {
    const r = c.r, cw = r[2] - r[0], ch = r[3] - r[1], L = Math.max(cw, ch), T = Math.min(cw, ch);
    if (L < ASK_LEN * pitch || T > 0.8 * pitch || T < 0.18 * pitch || L < 3 * T || c.n < 0.4 * cw * ch) continue;   // long, narrow, solid, thicker than a wall
    const area = cw * ch, H = cw >= ch;
    if (claimed.some(k => overlap(r, k) >= 0.3 * area)) continue;                                         // an aisle code already has it
    // the far piece of a coded aisle the map draws in two, or a row lined up with one: same line, small gap
    if (claimed.some(k => {
      const kH = k[2] - k[0] >= k[3] - k[1]; if (kH !== H) return false;
      const cross = H ? Math.min(r[3], k[3]) - Math.max(r[1], k[1]) : Math.min(r[2], k[2]) - Math.max(r[0], k[0]);
      const gap = H ? Math.max(k[0] - r[2], r[0] - k[2]) : Math.max(k[1] - r[3], r[1] - k[3]);
      return cross >= 0.5 * Math.min(T, H ? k[3] - k[1] : k[2] - k[0]) && gap <= 1.3 * pitch;
    })) continue;
    if (m.codes.some(p => p.x >= r[0] - pad && p.x <= r[2] + pad && p.y >= r[1] - pad && p.y <= r[3] + pad)) continue;   // a label sits on or by it
    if (no.some(k => overlap(r, k) >= 0.5 * Math.min(area, (k[2] - k[0]) * (k[3] - k[1])))) continue;      // you said it isn't an aisle
    out.push({ r, o: cw >= ch ? 'h' : 'v', key: r.map(Math.round).join(',') });
  }
  const band = Math.max(40, pitch * 2);                                                                     // top to bottom, then left to right
  out.sort((a, b) => Math.floor(a.r[1] / band) - Math.floor(b.r[1] / band) || a.r[0] - b.r[0]);
  let gaps = []; try { gaps = wallGaps(); } catch (e) { /* the plain check still runs */ }
  gaps = gaps.filter(g => !no.some(k => overlap(g.r, k) >= 0.5 * Math.min((g.r[2] - g.r[0]) * (g.r[3] - g.r[1]), (k[2] - k[0]) * (k[3] - k[1]))));
  const big = g => (g.r[2] - g.r[0]) * (g.r[3] - g.r[1]);
  return [...gaps, ...out.filter(c => !gaps.some(g => overlap(c.r, g.r) >= 0.3 * Math.min(big(g), (c.r[2] - c.r[0]) * (c.r[3] - c.r[1]))))];
}
// A wall has no back, so an even aisle on a wall is a run of shelving of its own, and the store map labels only odd
// numbers. Logan's meat wall (A32) runs between the deli wall (A31) and the bakery (A33) with no label at all. Look for
// that: two shelves labeled with consecutive odd numbers, lined up end to end, with a long stretch of unlabeled
// shelving between them. It's offered as "probably A32" among the shelves with no aisle code.
let outsideMask = null;
function outsideCells() {                         // the white beyond the store's outer wall, on a coarse grid (4 px cells)
  if (outsideMask && outsideMask.src === state.map.src) return outsideMask;
  isShelf(0, 0);
  const W = mapPix.w, H = mapPix.h, d = mapPix.d, f = 4, w = Math.floor(W / f), h = Math.floor(H / f), white = new Uint8Array(w * h), out = new Uint8Array(w * h), q = [];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let k = 0; for (let dy = 0; dy < f; dy += 2) for (let dx = 0; dx < f; dx += 2) { const p = ((y * f + dy) * W + x * f + dx) * 4; if (d[p] + d[p + 1] + d[p + 2] >= 3 * 251) k++; }
    white[y * w + x] = k === 4 ? 1 : 0;
  }
  const seed = i => { if (white[i] && !out[i]) { out[i] = 1; q.push(i); } };
  for (let x = 0; x < w; x++) { seed(x); seed((h - 1) * w + x); }
  for (let y = 0; y < h; y++) { seed(y * w); seed(y * w + w - 1); }
  for (let t = 0; t < q.length; t++) { const i = q[t], x = i % w; if (x > 0) seed(i - 1); if (x < w - 1) seed(i + 1); if (i >= w) seed(i - w); if (i < w * (h - 1)) seed(i + w); }
  outsideMask = { src: state.map.src, f, w, h, out };
  return outsideMask;
}
function wallGaps() {
  const m = state.marks; if (!state.map || !m.blocks.length) return [];
  isShelf(0, 0);
  const W = mapPix.w, H = mapPix.h, d = mapPix.d, pitch = shelfPitch(), minRun = Math.max(6, 0.15 * pitch), O = outsideCells(), out = [];
  const shelfPx = (x, y) => { const p = (y * W + x) * 4, r = d[p], g = d[p + 1], b = d[p + 2], v = (r + g + b) / 3; return v >= 205 && v <= 236 && Math.max(r, g, b) - Math.min(r, g, b) < 12; };
  const isOut = (x, y) => { const cx = Math.floor(x / O.f), cy = Math.floor(y / O.f); return cx < 0 || cy < 0 || cx >= O.w || cy >= O.h || O.out[cy * O.w + cx] === 1; };
  const rects = {}; for (const b of m.blocks) for (const [c, r] of Object.entries(b.shelves || {})) rects[c] = r;
  const claimed = [...Object.values(rects), ...Object.values(m.shelfFix || {})];
  const free = (x, y) => !claimed.some(k => x >= k[0] - 3 && x <= k[2] + 3 && y >= k[1] - 3 && y <= k[3] + 3);
  // which side of a shelf the store's outer wall is on (-1 or 1), if it's within a few aisles' width; 0 if neither
  const wallSide = (r, va) => {
    const mid = va ? (r[1] + r[3]) / 2 : (r[0] + r[2]) / 2;
    for (const sgn of [-1, 1]) for (let k = 4; k <= 3.5 * pitch; k += 4) {
      const x = va ? (sgn < 0 ? r[0] - k : r[2] + k) : mid, y = va ? mid : (sgn < 0 ? r[1] - k : r[3] + k);
      if (isOut(x, y)) return sgn;
    }
    return 0;
  };
  for (const a of m.codes) {
    if (!validCode(a.c) || !(num(a.c) % 2)) continue;
    const p = pre(a.c), n = num(a.c), next = p + (n + 2), even = p + (n + 1), ra = rects[a.c], rb = rects[next];
    if (!ra || !rb || codeOf(even) || ownShelf(even)) continue;
    const va = ra[3] - ra[1] > ra[2] - ra[0]; if (va !== rb[3] - rb[1] > rb[2] - rb[0]) continue;
    const L = va ? 1 : 0, C = va ? 0 : 1, len = r => r[L + 2] - r[L];   // along the shelves, and across them
    if (len(ra) < ASK_LEN * pitch || len(rb) < ASK_LEN * pitch) continue;                   // two real runs of shelving
    const first = ra[L + 2] <= rb[L] ? ra : rb, second = first === ra ? rb : ra, g0 = Math.ceil(first[L + 2]) + 2, g1 = Math.floor(second[L]) - 2;
    if (g1 - g0 < ASK_LEN * pitch) continue;                                                   // end to end, with room between
    if (Math.max(ra[C], rb[C]) - Math.min(ra[C + 2], rb[C + 2]) > 2 * pitch) continue;          // and lined up
    const sa = wallSide(ra, va); if (!sa || wallSide(rb, va) !== sa) continue;               // both against the outer wall
    // between them, from the outer wall to just past the shelves' fronts: the biggest piece of unlabeled shelf
    const front = sa < 0 ? Math.max(ra[C + 2], rb[C + 2]) + 0.3 * pitch : Math.min(ra[C], rb[C]) - 0.3 * pitch;
    const back = sa < 0 ? Math.min(ra[C], rb[C]) - 3.5 * pitch : Math.max(ra[C + 2], rb[C + 2]) + 3.5 * pitch;
    const c0 = Math.max(0, Math.floor(Math.min(front, back))), c1 = Math.min((va ? W : H) - 1, Math.ceil(Math.max(front, back)));
    const cw = c1 - c0 + 1, lh = g1 - g0 + 1, mk = new Uint8Array(cw * lh);
    for (let t = 0; t < lh; t++) {
      let run = 0;
      for (let u = 0; u <= cw; u++) {                     // only pieces at least minRun thick, not the thin line of a wall
        const x = va ? c0 + u : g0 + t, y = va ? g0 + t : c0 + u, on = u < cw && shelfPx(x, y) && free(x, y);
        if (on) { run++; continue; }
        if (run >= minRun) for (let k = u - run; k < u; k++) mk[t * cw + k] = 1;
        run = 0;
      }
    }
    const lab = new Int32Array(cw * lh); let best = null, idn = 0;
    for (let i0 = 0; i0 < mk.length; i0++) {
      if (!mk[i0] || lab[i0]) continue;
      idn++; const st = [i0]; lab[i0] = idn; let cnt = 0, u0 = cw, u1 = 0, t0 = lh, t1 = 0;
      while (st.length) {
        const i = st.pop(), u = i % cw, t = (i - u) / cw; cnt++;
        if (u < u0) u0 = u; if (u > u1) u1 = u; if (t < t0) t0 = t; if (t > t1) t1 = t;
        for (const j of [u > 0 ? i - 1 : -1, u < cw - 1 ? i + 1 : -1, t > 0 ? i - cw : -1, t < lh - 1 ? i + cw : -1]) if (j >= 0 && mk[j] && !lab[j]) { lab[j] = idn; st.push(j); }
      }
      if (!best || cnt > best.cnt) best = { cnt, u0, u1, t0, t1 };
    }
    if (!best || best.t1 - best.t0 < Math.max(ASK_LEN * pitch, 0.3 * lh) || best.cnt < 1.5 * pitch * minRun) continue;   // a real stretch of the gap
    const r = (va ? [c0 + best.u0, g0 + best.t0, c0 + best.u1 + 1, g0 + best.t1 + 1] : [g0 + best.t0, c0 + best.u0, g0 + best.t1 + 1, c0 + best.u1 + 1]).map(Math.round);
    const end = va ? { x: (r[0] + r[2]) / 2, y: first === ra ? r[1] + 4 : r[3] - 4 } : { x: first === ra ? r[0] + 4 : r[2] - 4, y: (r[1] + r[3]) / 2 };   // the end next to the odd shelf below it in number
    out.push({ r, o: va ? 'v' : 'h', key: r.join(','), sug: even, between: [a.c, next], end });
  }
  return out;
}
function unlList() {
  const m = state.marks;
  if (!state.map || isSams()) return [];       // every Sam's Club shelf carries its own labels
  if (m.codes.length && m.blocksSig !== blockSig(m.codes)) { try { regroup(); } catch (e) { /* the older groups will do */ } }
  const key = [state.store.id, state.map.w, m.codes.length, m.blocksSig, (m.notAisles || []).length, Object.keys(m.shelfFix || {}).length].join('|');
  if (!state.unl || state.unl.key !== key) state.unl = { key, list: unlabeledShelves() };
  return state.unl.list;
}
function showRect(r, zoom = 0.75) {
  const box = viewer.getBoundingClientRect(), sc = Math.min(0.9, zoom * Math.min(box.width / Math.max(60, r[2] - r[0]), box.height / Math.max(60, r[3] - r[1])));
  centerOn((r[0] + r[2]) / 2, (r[1] + r[3]) / 2, sc);
}
// everything the Sections step asks about: long shelf groups, then long painted display strips
function sectionAsks() {
  const m = state.marks, pitch = shelfPitch(), min = ASK_LEN * pitch;
  const label = cs => cs.length === 1 ? cs[0] : `${cs[0]} to ${cs[cs.length - 1]}`;
  const shelves = m.blocks.filter(b => groupLen(b) >= min && !isTable(b.prefix)).map(b => ({ kind: 'shelf', id: b.id, b, axis: b.axis === 'h' || b.axis === 'v' ? b.axis : null, name: label(b.codes), n: b.codes.length,
    get start() { return b.start; }, set start(v) { b.start = v; } }));
  const zones = zoneStrips(pitch).map(zs => ({ kind: 'zone', id: 'zone:' + zs.code, code: zs.code, axis: zs.axis, r: zs.r, name: isNaN(num(zs.code)) ? `${zs.code} displays` : zs.code,
    get start() { return (m.zoneStart || {})[zs.code] || null; },
    set start(v) { m.zoneStart = { ...(m.zoneStart || {}) }; if (v) m.zoneStart[zs.code] = v; else delete m.zoneStart[zs.code]; } }));
  return [...shelves, ...zones];
}
function sectionRuns() { return sectionAsks(); }

// ---------- even aisles: the back of the odd one, or a shelf of their own ----------
// A Walmart map labels odd aisles only. An even aisle is usually the other side of the odd one before it (A2 behind
// A1), but not always: a shelf along the outside wall has no back, and cooler stations (AC) stand on their own. Setup
// asks only about those: an even aisle behind a wall shelf or in the AC run. Every other one is taken as the back of
// its odd one, and one that turns out not to be can be typed in and drawn.
function shelfRectOf(code) { for (const b of state.marks.blocks) if (b.shelves && b.shelves[code]) return b.shelves[code]; return null; }
function onWall(r) {                               // the outside of the store right behind one long side of a shelf
  const O = outsideCells(), f = O.f, reach = 1.2 * shelfPitch(), H = r[2] - r[0] >= r[3] - r[1];
  const out = (x, y) => { const i = Math.floor(x / f), j = Math.floor(y / f); return i >= 0 && j >= 0 && i < O.w && j < O.h && O.out[j * O.w + i] === 1; };
  for (const side of [-1, 1]) {
    let n = 0;
    for (let k = 1; k <= 5; k++) {
      const t = k / 6;
      for (let d = 4; d <= reach; d += 4) {
        const x = H ? r[0] + (r[2] - r[0]) * t : side < 0 ? r[0] - d : r[2] + d, y = H ? (side < 0 ? r[1] - d : r[3] + d) : r[1] + (r[3] - r[1]) * t;
        if (out(x, y)) { n++; break; }
      }
    }
    if (n >= 3) return true;
  }
  return false;
}
let backCache = null;
function backPairs() {
  const m = state.marks; if (!state.map || isSams()) return [];
  const key = [state.store.id, m.blocksSig, m.codes.length, JSON.stringify(m.backs || {}), Object.keys(m.shelfFix || {}).length].join('|');
  if (backCache && backCache.key === key) return backCache.list;
  const list = [], seen = new Set();
  for (const b of m.blocks) for (const [c, r] of Object.entries(b.shelves || {})) {
    const p = pre(c), n = num(c);
    if (!p || isNaN(n) || n % 2 === 0 || !validCode(c)) continue;
    const even = p + (n + 1), ans = (m.backs || {})[even] || '';
    if (seen.has(even) || (codeOf(even) && !ans)) continue;       // labelled on the map already: its own shelf
    seen.add(even);
    const wall = onWall(r);
    list.push({ odd: c, even, r, ans, wall, ask: wall || p === 'AC' || !!ans });
  }
  list.sort((a, b) => pre(a.odd).localeCompare(pre(b.odd)) || num(a.odd) - num(b.odd));
  backCache = { key, list };
  return list;
}
function nextBack(after) {                         // the next one not yet answered, after this one, else from the top
  const all = backPairs().filter(x => x.ask), i = all.findIndex(x => x.even === after);
  const nx = all.slice(i + 1).find(x => !x.ans) || all.find(x => !x.ans);
  return nx ? nx.even : null;
}
const BACK_TEXT = { back: 'On the back', own: 'Its own shelf', none: "Doesn't exist" };
function panelBacks() {
  const m = state.marks, every = backPairs(), all = every.filter(x => x.ask), left = all.filter(x => !x.ans);
  const out = [deckHead('Even aisles', all.length ? `${all.length - left.length} of ${all.length} checked` : '', 'backs')];
  if (!state.map) { out.push(el('p', { text: 'Build a map in step 1 first.' }), deckFoot()); return out; }
  const typeIn = el('input', { type: 'text', placeholder: 'Like A12', 'aria-label': 'Even aisle that is somewhere else', autocapitalize: 'characters', size: 8 });
  const typed = () => {
    const v = typeIn.value.trim().toUpperCase(), x = every.find(y => y.even === v);
    if (!x) { flash(validCode(v) && num(v) % 2 === 0 ? `${pre(v)}${num(v) - 1} isn't on the map: add it under Codes first` : 'Type an even aisle, like A12'); return; }
    pushUndo(); m.backs = { ...(m.backs || {}), [v]: 'own' }; state.sel.back = v; state.sel.shownBack = null; afterChange();
    if (!shelfRectOf(v)) setMode('shelfbox', { fixCode: v });
  };
  typeIn.addEventListener('keydown', e => { if (e.key === 'Enter') typed(); });
  const typeRow = more('Another even aisle is somewhere else', el('p', { cls: 'note', text: 'Every even aisle not listed here is taken as the back of the odd one before it. If one is not, type it and drag a box over where it really is.' }),
    el('div', { cls: 'row' }, typeIn, el('button', { cls: 'btn alt small', text: 'Draw it', on: { click: typed } })));
  if (!all.length) { out.push(el('p', { text: 'No even aisle here sits behind a wall shelf or in a cooler station run, so each is taken as the back of the odd one before it.' }), typeRow, deckFoot()); return out; }
  out.push(el('p', { cls: 'note', text: `Walmart's map only prints odd aisle numbers, so the app assumes each even aisle is the other side of the shelf before it: A14 is the back of A13. These ${all.length} might not be, because that shelf runs along an outside wall (so it has no back) or it's an AC cooler station. The rest are taken as the back.` }));
  let cur = all.find(x => x.even === state.sel.back);
  if (!cur && state.sel.back !== null) cur = left[0];
  if (cur && state.sel.shownBack !== cur.even) {
    state.sel.back = cur.even; state.sel.shownBack = cur.even;
    const er = shelfRectOf(cur.even), r = er ? [Math.min(cur.r[0], er[0]), Math.min(cur.r[1], er[1]), Math.max(cur.r[2], er[2]), Math.max(cur.r[3], er[3])] : cur.r;
    requestAnimationFrame(() => { showRect(r, 0.45); draw(); });
  }
  const answer = (x, v) => {
    pushUndo();
    if (v !== 'own' && x.ans === 'own') {           // it had a shelf of its own: take that off again
      if (m.shelfFix) delete m.shelfFix[x.even];
      m.codes = m.codes.filter(r => r.c !== x.even);
      regroup();
    }
    m.backs = { ...(m.backs || {}), [x.even]: v };
    if (v === 'own' && !shelfRectOf(x.even)) { afterChange(); setMode('shelfbox', { fixCode: x.even }); return; }
    state.sel.back = nextBack(x.even); state.sel.shownBack = null; afterChange();
  };
  if (!cur && !left.length) out.push(el('p', {}, el('b', { text: 'Every even aisle is checked.' }), ' Open the list below to change one.'));
  else if (!cur) out.push(el('p', {}, `${left.length} to check. `, el('button', { cls: 'linkbtn', text: 'Start', on: { click: () => { state.sel.back = left[0].even; state.sel.shownBack = null; renderPanel(); } } })));
  else {
    const drawn = !!shelfRectOf(cur.even);
    out.push(el('div', { cls: 'card tight current' },
      el('p', {}, el('b', { text: `Is ${cur.even} the other side of ${cur.odd}'s shelf?` }), cur.ans ? el('span', { cls: 'tag', text: BACK_TEXT[cur.ans] + (cur.ans === 'own' && !drawn ? ', not drawn yet' : '') }) : null),
      el('p', { cls: 'note', text: cur.wall ? `${cur.odd} (gold) runs along the outside wall, so it has no back. ${cur.even} is probably a shelf of its own somewhere else, or there's no ${cur.even}.` : pre(cur.odd) === 'AC' ? `AC aisles are cooler stations, which often stand on their own. ${cur.odd} is outlined in gold. If ${cur.even} is somewhere else, tap Its own shelf and drag a box over it.` : `${cur.odd} is outlined in gold. If ${cur.even} is somewhere else, tap Its own shelf and drag a box over where ${cur.even} really is.` }),
      el('div', { cls: 'row' },
        el('button', { cls: 'btn small' + (cur.ans === 'back' ? ' on' : ''), text: 'On the back', on: { click: () => answer(cur, 'back') } }),
        el('button', { cls: 'btn small' + (cur.ans === 'own' ? ' on' : ''), text: 'Its own shelf', on: { click: () => answer(cur, 'own') } }),
        el('button', { cls: 'btn alt small' + (cur.ans === 'none' ? ' on' : ''), text: `No ${cur.even}`, on: { click: () => answer(cur, 'none') } })),
      cur.ans === 'own' ? el('div', { cls: 'links' }, el('button', { cls: 'linkbtn', text: drawn ? `Redraw ${cur.even}'s shelf` : `Draw ${cur.even}'s shelf`, on: { click: () => setMode('shelfbox', { fixCode: cur.even }) } })) : null,
      el('div', { cls: 'links' },
        el('button', { cls: 'linkbtn', text: 'Skip', on: { click: () => { const all2 = backPairs().filter(x => x.ask), i = all2.findIndex(x => x.even === cur.even), nx = all2.slice(i + 1).find(x => !x.ans); state.sel.back = nx ? nx.even : null; state.sel.shownBack = null; renderPanel(); draw(); } } }),
        left.length > 1 ? el('button', { cls: 'linkbtn', text: `The other ${left.filter(x => x !== cur).length} unchecked are on the back`, on: { click: () => askDialog('Mark the rest as on the back?', `Every even aisle you haven't checked yet is taken as the back of the odd one before it. You can change any of them in the list.`, 'Mark them', () => { pushUndo(); const b2 = { ...(m.backs || {}) }; for (const x of left) if (x !== cur) b2[x.even] = 'back'; m.backs = b2; afterChange(); }, 'Cancel', 'btn') } }) : null)));
  }
  out.push(more(`All ${all.length} to check`, el('ul', { cls: 'list backlist' }, ...all.map(x => el('li', {},
    el('button', { cls: 'linkbtn', text: `${x.even}`, on: { click: () => { state.sel.back = x.even; state.sel.shownBack = null; renderPanel(); } } }),
    el('span', { cls: 'grow', text: ` ${x.ans ? BACK_TEXT[x.ans] : 'Not checked'}${x.ans === 'own' && !shelfRectOf(x.even) ? ', not drawn yet' : ''}${x.wall ? ' · wall' : pre(x.odd) === 'AC' ? ' · cooler station' : ''}` }))))));
  out.push(typeRow, deckFoot());
  return out;
}
function showBlock(a) {
  state.sel.block = a.id; state.sel.shown = a.id;
  const r = a.kind === 'zone' ? a.r : blockRect(a.b || a); if (!r) return;
  const box = viewer.getBoundingClientRect(), sc = Math.min(0.6, 0.75 * Math.min(box.width / Math.max(40, r[2] - r[0]), box.height / Math.max(40, r[3] - r[1])));
  centerOn((r[0] + r[2]) / 2, (r[1] + r[3]) / 2, sc);
}
function panelSections() {
  const m = state.marks;
  if (state.map && m.codes.length && (m.blocksV !== BLOCKS_V || m.blocksSig !== blockSig(m.codes))) {   // codes placed or moved since grouping
    try { const r = regroup(); if (r.had) state.regrouped = state.regrouped || r; scheduleSave(); } catch (e) { /* keep the old groups */ }
  }
  const asks = sectionAsks(), min = ASK_LEN * shelfPitch(), small = m.blocks.filter(b => groupLen(b) < min && !isTable(b.prefix));
  const answered = asks.filter(a => a.start).length;
  let cur = asks.find(a => a.id === state.sel.block) || asks.find(a => !a.start) || null;
  if (cur && state.sel.shown !== cur.id) requestAnimationFrame(() => showBlock(cur));
  const nextOpen = from => { const i = asks.indexOf(from); return [...asks.slice(i + 1), ...asks.slice(0, i)].find(a => !a.start && a !== from) || null; };
  const goTo = a => { if (a) showBlock(a); else { state.sel.block = null; state.sel.shown = null; } renderPanel(); draw(); };
  const out = [deckHead('Sections', `${answered} of ${asks.length} answered`, 'sections')];
  if (answered < asks.length) out.push(el('p', { cls: 'note', text: "Spark gives each item a section number, like Section 22. Sections count from one end of the aisle to the other, about 4 feet each, but the map doesn't show which end is 1. Tap the end of the outlined aisle where section 1 is. Not sure? Look up any item in that aisle in the Walmart app: its pin shows which end the low numbers are." }));
  if (state.regrouped) {
    const r = state.regrouped, left = asks.filter(a => !a.start).length;
    out.push(el('div', { cls: 'card tight' }, el('p', { text: `Shelf outlines were measured again, more accurately. ${r.kept} group${r.kept === 1 ? '' : 's'} kept your earlier answer; ${left} still need${left === 1 ? 's' : ''} one.` }),
      el('button', { cls: 'btn alt small', text: 'Got it', on: { click: () => { state.regrouped = null; renderPanel(); } } })));
  }
  const ends = a => a.axis === 'h' ? [['left', 'Left end'], ['right', 'Right end']] : a.axis === 'v' ? [['top', 'Top end'], ['bottom', 'Bottom end']]
    : [['left', 'Left'], ['right', 'Right'], ['top', 'Top'], ['bottom', 'Bottom']];
  const set = (a, v) => { pushUndo(); const was = a.start; a.start = v; afterChange(); if (!was) goTo(nextOpen(a) || a); };
  if (cur) {
    const what = cur.kind === 'zone' ? `painted ${zoneSpots(cur.code).length > 1 ? 'spots running' : 'strip running'} ${cur.axis === 'h' ? 'left to right' : 'up and down'}. Which end is ${isNaN(num(cur.code)) ? cur.code + '1' : 'section 1'}?`
      : `${cur.n} shel${cur.n === 1 ? 'f' : 'ves'} running ${cur.axis === 'h' ? 'left to right' : cur.axis === 'v' ? 'up and down' : 'at an angle'}. Which end is section 1?`;
    const turn = () => {
      pushUndo();
      const to = cur.axis === 'h' ? 'v' : 'h', first = cur.b.codes[0];
      m.turn = { ...(m.turn || {}) }; for (const c of cur.b.codes) m.turn[c] = to;
      regroup();
      const nb = m.blocks.find(x => x.codes.includes(first)); state.sel.block = nb ? nb.id : null; state.sel.shown = null;
      afterChange();
    };
    out.push(el('div', { cls: 'card tight current' },
      el('p', {}, el('b', { text: cur.name }), ' · ' + what),
      el('div', { cls: 'chips big' + (cur.axis ? '' : ' four') }, ...ends(cur).map(([v, t]) => el('button', { cls: 'chip', 'aria-pressed': String(cur.start === v), text: t, on: { click: () => set(cur, v) } }))),
      el('div', { cls: 'links' },
        el('button', { cls: 'linkbtn', text: 'Skip', on: { click: () => goTo(nextOpen(cur)) } }),
        el('button', { cls: 'linkbtn', text: 'Answer the rest', on: { click: e => { const d = e.target.closest('.panel').querySelector('details.more'); if (d) { d.open = true; d.scrollIntoView({ block: 'nearest' }); } } } }),
        cur.kind === 'shelf' && cur.axis ? el('button', { cls: 'linkbtn', text: cur.axis === 'h' ? 'They run up and down' : 'They run left to right', on: { click: turn } }) : null,
        cur.kind === 'shelf' ? el('button', { cls: 'linkbtn', text: 'Sections in these aisles', on: { click: () => secDialog([cur.b], 'Sections in these aisles') } }) : null)));
  } else out.push(el('p', { text: asks.length ? 'Every aisle and display strip has its section 1 end. To change one, open More below and tap it.' : 'No shelf groups found yet. Place more aisle codes first.' }));
  const bulk = (axis, st) => { pushUndo(); let k = 0; for (const a of asks) if (!a.start && a.axis === axis) { a.start = st; k++; } flash(k ? `Set ${k}` : 'Nothing left to set'); state.sel.block = null; state.sel.shown = null; afterChange(); };
  const extra = [el('p', { cls: 'note', text: "Only aisles and longer fixtures are asked about; small squares and single pallets hold a section or two, so their items go to the middle, and produce tables and pallets are reached from any side. Not sure which end? Look up an item from that shelf in the Walmart app: its section number and pin show which end is low." })];
  if (asks.some(a => !a.start)) extra.push(el('b', { text: 'Answer all the rest at once' }),
    el('div', { cls: 'row' }, el('span', { cls: 'grow note', text: 'Left-right ones' }), el('button', { cls: 'chip', text: 'Left', on: { click: () => bulk('h', 'left') } }), el('button', { cls: 'chip', text: 'Right', on: { click: () => bulk('h', 'right') } })),
    el('div', { cls: 'row' }, el('span', { cls: 'grow note', text: 'Up-down ones' }), el('button', { cls: 'chip', text: 'Top', on: { click: () => bulk('v', 'top') } }), el('button', { cls: 'chip', text: 'Bottom', on: { click: () => bulk('v', 'bottom') } })));
  extra.push(el('b', { text: 'All of them' }), el('div', { cls: 'chips' }, ...asks.map(a => el('button', { cls: 'chip', 'aria-pressed': String(a === cur), on: { click: () => goTo(a) } },
    a.kind === 'zone' ? a.code + ' displays' : a.b.codes.length === 1 ? a.b.codes[0] : `${a.b.codes[0]}–${a.b.codes[a.b.codes.length - 1]}`, el('span', { cls: 'tag', text: a.start || '?' })))));
  const kinds = [...new Set(m.blocks.map(b => b.prefix))].filter(k => TABLE_KINDS.includes(k) || k in (m.tables || {}) || m.blocks.every(b => b.prefix !== k || b.axis === 'x')).sort();   // the usual ones, and kinds with no aisle-like shelf (bakery tables)
  if (kinds.length && !isSams()) extra.push(el('b', { text: 'Tables and pallets' }),
    el('p', { cls: 'note', text: "On these, which side or end an item is on follows no rule, so each one is a single stop and the route reaches it from whichever side is closest. Untick a kind to place its items by section, like an aisle." }),
    el('div', { cls: 'chips' }, ...kinds.map(k => el('button', { cls: 'chip', 'aria-pressed': String(isTable(k)), text: k, on: { click: () => { pushUndo(); m.tables = { ...(m.tables || {}), [k]: !isTable(k) }; if (m.tables[k] === TABLE_KINDS.includes(k)) delete m.tables[k]; afterChange(); } } }))));
  if (small.length) {
    const sl = el('ul', { cls: 'list' });
    for (const b of small) {
      const n = b.codes.length, name = n === 1 ? b.codes[0] : `${b.codes[0]} to ${b.codes[n - 1]}`;
      sl.append(el('li', {}, el('span', { cls: 'grow', text: name }),
        el('div', { cls: 'chips' }, ...[['left', 'L'], ['right', 'R'], ['top', 'T'], ['bottom', 'B']].map(([v, t]) => el('button', { cls: 'chip', 'aria-label': v, 'aria-pressed': String(b.start === v), text: t, on: { click: () => { pushUndo(); b.start = b.start === v ? null : v; state.sel.block = b.id; afterChange(); } } }))),
        ...((b.axis === 'x' && n <= 3) || n === 1 ? b.codes.map(c => el('button', { cls: 'linkbtn', text: `Draw the shelf for ${c}`, on: { click: () => {
          state.sel.block = b.id; const r0 = blockRect(b);
          if (r0) centerOn((r0[0] + r0[2]) / 2, (r0[1] + r0[3]) / 2, Math.min(0.8, state.view.s * 1.5));
          setMode('shelfbox', { fixCode: c });
        } } })) : [])));
    }
    extra.push(el('b', { text: `Small fixtures (${small.length}, optional)` }), sl);
  }
  extra.push(el('b', { text: 'Sections per aisle (optional)' }),
    el('p', { cls: 'note', text: "Each aisle's section count is estimated from its length on the map, about 4 feet a section. If you count an aisle's sections in the store, typing the number in places its items more exactly." }),
    el('button', { cls: 'btn alt small', text: 'Section counts for every aisle', on: { click: () => secDialog(m.blocks, 'Sections per aisle') } }));
  out.push(more('More: answer the rest, all of them', ...extra));
  out.push(deckFoot(null, { label: answered === asks.length ? 'Looks good, next' : 'Next' }));
  return out;
}

function panelDisplays() {
  const m = state.marks, z = m.zones, pal = displayPalette();
  const painted = Object.values(z.cells).filter(s => s.size).length;
  if (!pal.some(x => x.code === state.sel.zone)) state.sel.zone = (pal.find(x => !x.any) || pal[0]).code;
  const out = [deckHead('Display zones', 'optional', 'setup'),
    el('p', { text: 'Items on pallets and end displays are listed as codes like GR1 or FT2. Each number is its own place: GR1 and GR2 can be on opposite sides of the store. Pick one and paint roughly where it stands. Paint a row as a strip and the next step asks which end is section 1.' })];
  out.push(el('div', { cls: 'chips pal' }, ...pal.map(x => {
    const c = x.code, n = (z.cells[c] && z.cells[c].size) || 0;
    return el('button', { cls: 'chip', 'aria-pressed': String(state.sel.zone === c), on: { click: () => { state.sel.zone = c; if (state.mode === 'pan') setMode('paint'); else { renderPanel(); renderHint(); } } } },
      el('span', { cls: 'sw', style: `background:${zoneColor(c)}` }), x.any ? `${c}, any not painted on its own` : `${c}${x.name && num(c) === 1 ? ' ' + x.name : ''}`, n ? el('span', { cls: 'tag', text: String(n) }) : null);
  })));
  const tool = (mode, text) => el('button', { cls: 'btn small' + (state.mode === mode ? ' on' : ' alt'), text, on: { click: () => setMode(state.mode === mode ? 'pan' : mode) } });
  out.push(el('div', { cls: 'row' }, tool('paint', 'Paint'), tool('erase', 'Erase'), state.mode !== 'pan' ? el('button', { cls: 'btn alt small', text: 'Move the map', on: { click: () => setMode('pan') } }) : null));
  const other = el('input', { type: 'text', placeholder: 'MW1 or PR', 'aria-label': 'Another display code like MW1, or a whole kind like PR', autocapitalize: 'characters', maxlength: 5, size: 7 });
  const line = m.lines[state.sel.zone] || [];
  out.push(el('p', { cls: 'note', text: 'Paint only the ones your store has. Every kind shows 1 and 2, since a kind with a 1 usually has a 2; a higher number, like GR3, appears once an order shows it. Items on a display you haven\'t painted show under Not on the route.' }));
  out.push(more('More: other codes, number line, grid size',
    el('div', { cls: 'row' }, other, el('button', { cls: 'btn alt small', text: 'Add a code', on: { click: () => { let v = other.value.trim().toUpperCase(); if (!/^[A-Z]{2,3}\d{0,2}$/.test(v)) { flash('Use a display code, like MW1, or a kind, like PR'); return; } z.cells[v] = z.cells[v] || new Set(); state.sel.zone = v; renderPanel(); } } })),
    el('p', { cls: 'note', text: 'A whole row of one kind, like produce tables PR1 to PR6 side by side: add the kind alone (PR), paint the row, and tap a number line from display 1. Any PR not painted on its own goes there.' }),
    el('p', { cls: 'note', text: `Number line for ${state.sel.zone}: ${line.length ? line.length + ' points, starting at display 1' : 'none. If these displays run in a row, tap them in number order.'}` }),
    el('div', { cls: 'row' }, tool('line', 'Number line'),
      line.length ? el('button', { cls: 'btn alt small', text: 'Remove last point', on: { click: () => { pushUndo(); line.pop(); afterChange(); } } }) : null,
      line.length ? el('button', { cls: 'btn alt small', text: 'Clear line', on: { click: () => { pushUndo(); delete m.lines[state.sel.zone]; afterChange(); } } }) : null),
    z.cells[state.sel.zone] && z.cells[state.sel.zone].size ? el('button', { cls: 'btn danger small', text: `Clear ${state.sel.zone} squares`, on: { click: () => { pushUndo(); z.cells[state.sel.zone] = new Set(); afterChange(); } } }) : null,
    el('label', { cls: 'sl' }, `Grid square: ${z.cell} map pixels`,
      el('input', { type: 'range', min: 16, max: 96, step: 4, value: z.cell, on: { change: e => {
        pushUndo();
        const old = z.cell, nw = +e.target.value;
        for (const [k, s] of Object.entries(z.cells)) z.cells[k] = new Set([...s].map(key => { const [i, j] = key.split(',').map(Number); return Math.floor((i + 0.5) * old / nw) + ',' + Math.floor((j + 0.5) * old / nw); }));
        z.cell = nw; afterChange();
      } } }))));
  out.push(deckFoot(null, { label: painted ? 'Looks good, next' : 'Skip, next' }));
  return out;
}

function panelFill() {
  const m = state.marks, f = m.fill, es = openEdges(), key = edgesKey(es), accepted = es.length > 0 && f.ok === key;
  const out = [deckHead('Fill in', 'optional', 'setup'),
    el('p', { text: "Screenshots can miss part of the store, like the wall along the top or a strip by the registers, when Spark won't scroll that far. This checks the edges of your map and lets you fill in what's missing: add room where the map stops short, then paint the floor and walls you know are there. You can come back to it any time." })];
  if (!es.length) out.push(el('div', { cls: 'card' }, el('b', { text: 'Looks complete' }), el('p', { cls: 'note', text: 'The floor meets a wall all the way round, so nothing seems to be cut off.' })));
  else out.push(el('div', { cls: 'card' + (accepted ? '' : ' warn') },
    el('b', { text: accepted ? `${es.length} open stretch${es.length === 1 ? '' : 'es'}, marked as far as Spark goes` : `The map looks cut off in ${es.length} place${es.length === 1 ? '' : 's'}` }),
    el('p', { cls: 'note', text: 'Floor runs off the edge of your screenshots, or into a blank stretch they didn\'t cover, instead of meeting a wall. Outlined in red on the map.' }),
    el('ul', { cls: 'list' }, ...es.map(e => el('li', {}, el('span', { cls: 'grow', text: `${e.where.charAt(0).toUpperCase() + e.where.slice(1)}, about ${e.ft} ft` }),
      el('button', { cls: 'linkbtn', text: 'Show', on: { click: () => { window.scrollTo({ top: 0, behavior: 'smooth' }); showRect(e.r, 0.45); } } })))),
    el('div', { cls: 'row wrap' }, el('button', { cls: 'btn alt small', text: 'Add screenshots', on: { click: () => go('map') } }),
      accepted ? el('button', { cls: 'btn alt small', text: 'Undo "as far as Spark goes"', on: { click: () => { f.ok = ''; afterChange(); renderSteps(); } } })
        : el('button', { cls: 'btn small', text: "That's as far as Spark goes", on: { click: () => { f.ok = key; afterChange(); renderSteps(); } } }))));
  const side = (s0, t) => el('button', { cls: 'btn alt small', text: t, on: { click: () => { addRoom(s0); flash('Room added: about 30 feet'); requestAnimationFrame(fit); } } });
  const ft = v => Math.round(v / (pxPerFoot() || 4) / 5) * 5, added = ['top', 'right', 'bottom', 'left'].map((n, i) => f.pad[i] ? `${n} ${ft(f.pad[i])} ft` : '').filter(Boolean);
  out.push(el('h4', { text: 'Add room' }),
    el('p', { cls: 'note', text: 'Adds about 30 feet of blank space on one side, for a stretch the screenshots never reached. Tap again for more. The map you built is outlined in blue.' }),
    el('div', { cls: 'row wrap' }, side('top', '↑ Top'), side('bottom', '↓ Bottom'), side('left', '← Left'), side('right', '→ Right')),
    added.length ? el('p', { cls: 'note', text: `Added so far: ${added.join(', ')}. Undo takes it back.` }) : null);
  const brush = state.sel.brush || 'floor', on = state.mode === 'fill';
  const pick = (b0, t) => el('button', { cls: 'chip', 'aria-pressed': String(on && brush === b0), text: t, on: { click: () => { state.sel.brush = b0; setMode('fill'); } } });
  const nf = Object.keys(f.floor).length, nw = Object.keys(f.wall).length;
  out.push(el('h4', { text: 'Paint' }),
    el('p', { cls: 'note', text: 'Floor is where you can walk; walls are where the store ends or you can\'t get through. Drag over the map with one finger; two fingers move it.' }),
    el('div', { cls: 'chips' }, pick('floor', 'Floor'), pick('wall', 'Wall'), pick('erase', 'Erase')),
    nf || nw ? el('p', { cls: 'note', text: `Painted: ${nf} square${nf === 1 ? '' : 's'} of floor, ${nw} of wall.` }) : null,
    el('p', { cls: 'note', text: isSams() ? "Aisles in a filled-in stretch: when an order has one, tap Add it to the map under Not on the route, then tap where it is." : 'Aisles in a filled-in stretch: in Aisle labels, add the label, then Draw its shelf.' }));
  out.push(deckFoot(null, { label: es.length && !accepted ? 'Next' : 'Looks good, next' }));
  return out;
}
function panelSave() {
  const m = state.marks, nameIn = el('input', { type: 'text', value: state.store.name, placeholder: 'Store name, like Logan Supercenter', 'aria-label': 'Store name' });
  nameIn.addEventListener('change', () => { state.store.name = nameIn.value.trim(); renderSteps(); scheduleSave(); });
  const out = [deckHead('Finish', '', 'setup'), el('label', { cls: 'sl' }, 'Store name', nameIn)];
  nameIn.style.minHeight = '40px';
  if (!state.map) { out.push(el('p', { text: 'Build a map in step 1 first.' }), deckFoot(el('span'))); return out; }
  const runs = sectionRuns();
  const line = (ok, text, step) => el('li', {}, el('span', { cls: 'mark' + (ok ? ' ok' : ''), text: ok ? '✓' : '!' }), el('span', { cls: 'grow', text }),
    ok ? null : el('button', { cls: 'linkbtn', text: 'Fix', on: { click: () => go(step) } }));
  out.push(el('ul', { cls: 'checks' },
    line(!m.review.length, m.review.length ? `${m.review.length} codes still to place` : 'All codes placed', 'codes'),
    line(m.doors.length > 0, m.doors.length ? `${m.doors.length} door${m.doors.length === 1 ? '' : 's'}` : 'No doors marked', 'doors'),
    (() => { const es = openEdges(), ok = !es.length || m.fill.ok === edgesKey(es); return line(ok, !es.length ? 'The map\'s edges close all the way round' : ok ? `${es.length} open stretch${es.length === 1 ? '' : 'es'}, marked as far as Spark goes` : `The map looks cut off in ${es.length} place${es.length === 1 ? '' : 's'}`, 'fill'); })(),
    isSams() ? null : line(runs.length > 0 && runs.every(b => b.start), `${runs.filter(b => b.start).length} of ${runs.length} section ends answered`, 'sections'),
    isSams() ? null : (() => { const n = unlList().length; return line(!n, n ? `${n} shel${n === 1 ? 'f' : 'ves'} with no aisle label to check` : 'Every long shelf has a label', 'codes'); })(),
    isSams() ? null : (() => { const bp = backPairs().filter(x => x.ask), n = bp.filter(x => !x.ans).length, nd = bp.filter(x => x.ans === 'own' && !shelfRectOf(x.even)).length;
      return line(!n && !nd, n ? `${n} even aisle${n === 1 ? '' : 's'} not checked` : nd ? `${nd} even aisle${nd === 1 ? '' : 's'} of their own not drawn yet` : 'Every even aisle checked', 'backs'); })()));
  out.push(el('div', { cls: 'row' }, el('button', { cls: 'btn alt small', text: 'Share map file (backup)', on: { click: () => shareOpenMap() } }),
    el('button', { cls: 'btn alt small', text: 'Save picture', on: { click: exportPng } })));
  out.push(deckFoot(el('button', { cls: 'btn go grow', text: 'Shop with this map', on: { click: () => { flushSave(); state.editing = false; setTab('shop'); } } })));
  return out;
}

// ---------- saving, on this phone ----------
let saveTimer = 0, savePending = false;
function saveText() {
  if (state.saving.err) return 'Last save failed: ' + state.saving.err;
  if (state.saving.busy) return 'Saving';
  if (state.saving.last) return 'Saved on this phone at ' + new Date(state.saving.last).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) + '.';
  return 'Not saved yet';
}
function setSaveState() {
  const s = $('#saveState');
  s.textContent = !state.map || state.tab === 'help' ? '' : state.saving.err ? 'Save failed' : state.saving.busy ? 'Saving' : state.saving.last ? 'Saved' : 'Not saved yet';
  s.classList.toggle('bad', !!state.saving.err);
}
function scheduleSave(now) {
  setSaveState();
  if (!state.map) return;
  clearTimeout(saveTimer); savePending = true;
  saveTimer = setTimeout(() => { savePending = false; saveStore(); }, now ? 0 : 1200);
}
// write a waiting save right away (leaving the map, closing the app); the doc is read before anything else can change it
function flushSave() {
  if (!savePending) return;
  clearTimeout(saveTimer); savePending = false;
  if (!state.map || !state.map.asset || !state.store.id) { saveStore(); return; }
  const doc = serialize(); doc.thumb = state.store.thumb || ''; if (state.store.sample) doc.sample = 1;
  DB.put('stores', state.store.id, doc).then(() => { state.saving.last = Date.now(); setSaveState(); }).catch(e => { state.saving.err = (e && e.message) || 'unknown error'; setSaveState(); });
  touchRecent(state.store.id);
}
addEventListener('pagehide', flushSave);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushSave(); });
function mapCanvas() {                            // the picture as built: added room and painted floor are drawn over it each time
  const b = state.map.base || state.map.src, w = state.map.bw || state.map.w, h = state.map.bh || state.map.h;
  if (b instanceof HTMLCanvasElement) return b;
  const c = canvasOf(w, h); c.getContext('2d').drawImage(b, 0, 0); return c;
}
function makeThumb(c) {
  const w = 480, h = Math.max(1, Math.round(c.height * w / c.width)), t = canvasOf(w, h), g = t.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, w, h); g.imageSmoothingQuality = 'high'; g.drawImage(c, 0, 0, w, h);
  return t.toDataURL('image/jpeg', 0.72);
}
function serialize(withImage) {
  const m = state.marks;
  return {
    v: 2, app: 'shopping-for-strangers', name: state.store.name || 'Unnamed store', saved: Date.now(),
    ...(m.kind === 'sams' ? { kind: 'sams' } : {}),
    map: { asset: state.map.asset || null, w: state.map.bw || state.map.w, h: state.map.bh || state.map.h, clean: 1, built: state.map.built || Date.now() },
    codes: m.codes.map(r => [r.c, Math.round(r.x * 10) / 10, Math.round(r.y * 10) / 10, r.st]),
    review: m.review, doors: m.doors, fixes: m.fixes || {},
    ...(m.checkouts.length ? { checkouts: m.checkouts, checkHours: m.checkouts.map((_, k) => (m.checkHours || [])[k] || { always: true }) } : {}),
    blocks: m.blocks.map(b => ({ id: b.id, prefix: b.prefix, codes: b.codes, axis: b.axis, start: b.start, ...(b.shelves ? { shelves: b.shelves } : {}) })),
    blocksV: m.blocksV || 1, blocksSig: m.blocksSig || '', turn: m.turn || {}, shelfFix: m.shelfFix || {},
    zones: { cell: m.zones.cell, cells: Object.fromEntries(Object.entries(m.zones.cells).filter(([, s]) => s.size).map(([k, s]) => [k, [...s]])) },
    lines: m.lines, zoneStart: m.zoneStart || {}, notAisles: m.notAisles || [], backs: m.backs || {},
    secCount: m.secCount || {}, secSeen: m.secSeen || {}, secPending: m.secPending || {},
    ...(m.tables && Object.keys(m.tables).length ? { tables: m.tables } : {}),
    ...(m.scales && m.scales.length ? { scales: m.scales } : {}),
    ...(m.fill && (m.fill.pad.some(Boolean) || Object.keys(m.fill.floor).length || Object.keys(m.fill.wall).length || m.fill.ok) ? { fill: m.fill } : {}),
    ...(withImage ? { mapImage: withImage } : {}),
  };
}
const pt2 = p => Array.isArray(p) && p.length === 2 && p.every(v => isFinite(+v)) ? p.map(Number) : null;
const secNums = o => Object.fromEntries(Object.entries(o || {}).filter(([k, v]) => /^[A-Z]{1,3}\d{1,3}$/.test(k) && Number.isInteger(+v) && +v >= 1 && +v < 100).map(([k, v]) => [k, +v]));
function deserialize(d) {
  const marks = unpack({
    kind: d.kind === 'sams' ? 'sams' : '',
    codes: (d.codes || []).map(([c, x, y, st]) => ({ c: String(c), x: +x, y: +y, st: String(st || 'r') })),
    review: (d.review || []).map(String), doors: (d.doors || []).map(pt2).filter(Boolean), scales: (Array.isArray(d.scales) ? d.scales : []).map(pt2).filter(Boolean),
    checkouts: (Array.isArray(d.checkouts) ? d.checkouts : d.checkout ? [d.checkout] : []).filter(r => Array.isArray(r) && r.length === 4).map(r => r.map(Number)),
    checkHours: (Array.isArray(d.checkHours) ? d.checkHours : []).map(h => h && !h.always && /^\d{1,2}:\d{2}$/.test(h.open) && /^\d{1,2}:\d{2}$/.test(h.close) ? { always: false, open: h.open, close: h.close } : { always: true }),
    pickup: pt2(d.pickup), fixes: Object.fromEntries(Object.entries(d.fixes || {}).map(([k, p]) => [String(k), pt2(p)]).filter(([, p]) => p)),
    blocks: (d.blocks || []).map(b => ({ id: String(b.id), prefix: String(b.prefix), codes: (b.codes || []).map(String), axis: ['h', 'v', 'x', 'row', 'col'].includes(b.axis) ? b.axis : 'x', start: ['left', 'right', 'top', 'bottom'].includes(b.start) ? b.start : null,
      ...(b.shelves && typeof b.shelves === 'object' ? { shelves: Object.fromEntries(Object.entries(b.shelves).filter(([, r]) => Array.isArray(r) && r.length === 4).map(([k, r]) => [String(k), r.map(Number)])) } : {}) })),
    blocksV: Number(d.blocksV) || 1, blocksSig: String(d.blocksSig || ''), turn: Object.fromEntries(Object.entries(d.turn || {}).filter(([, o]) => o === 'h' || o === 'v')),
    shelfFix: Object.fromEntries(Object.entries(d.shelfFix || {}).filter(([, r]) => Array.isArray(r) && r.length === 4).map(([k, r]) => [String(k), r.map(Number)])),
    zones: d.zones || { cell: 36, cells: {} }, lines: d.lines || {},
    notAisles: (Array.isArray(d.notAisles) ? d.notAisles : []).map(String).filter(k => /^\d+,\d+,\d+,\d+$/.test(k)),
    backs: Object.fromEntries(Object.entries(d.backs && typeof d.backs === 'object' ? d.backs : {}).filter(([k, v]) => validCode(k) && ['back', 'own', 'none'].includes(v))),
    zoneStart: Object.fromEntries(Object.entries(d.zoneStart || {}).filter(([, v]) => ['left', 'right', 'top', 'bottom'].includes(v)).map(([k, v]) => [String(k), v])),
    secCount: secNums(d.secCount), secSeen: secNums(d.secSeen),
    tables: Object.fromEntries(Object.entries(d.tables && typeof d.tables === 'object' ? d.tables : {}).filter(([k, v]) => /^[A-Z]{1,3}$/.test(k) && typeof v === 'boolean')),
    fill: (() => { const f = d.fill && typeof d.fill === 'object' ? d.fill : {}, keys = o => Object.fromEntries(Object.keys(o && typeof o === 'object' ? o : {}).filter(k => /^-?\d+,-?\d+$/.test(k)).map(k => [k, 1]));
      return { pad: Array.isArray(f.pad) && f.pad.length === 4 ? f.pad.map(v => Math.max(0, +v || 0)) : [0, 0, 0, 0], cell: +f.cell || 0, color: Array.isArray(f.color) && f.color.length === 3 ? f.color.map(Number) : null, floor: keys(f.floor), wall: keys(f.wall), ok: String(f.ok || '') }; })(),
    secPending: Object.fromEntries(Object.entries(d.secPending || {}).filter(([k, v]) => /^[A-Z]{1,3}\d{1,3}$/.test(k) && v && Number.isInteger(+v.n) && +v.n >= 1 && +v.n < 100).map(([k, v]) => [k, { n: +v.n, order: String(v.order || ''), t: +v.t || 0 }])),
  });
  return marks;
}
async function saveStore() {
  if (!state.map) return;
  if (state.saving.busy) { state.saving.again = true; return; }
  state.saving.busy = true; state.saving.err = ''; setSaveState(); refreshSaveNote();
  try {
    if (!state.map.asset) {
      const c = mapCanvas(), blob = await toBlob(c, 'image/png'), id = newId();
      await DB.put('blobs', id, { type: blob.type || 'image/png', buf: await blob.arrayBuffer() });
      state.map.asset = id;
      state.store.thumb = makeThumb(c);
    }
    if (!state.store.id) state.store.id = newId();
    const doc = serialize(); doc.thumb = state.store.thumb || '';
    if (state.store.sample) doc.sample = 1;
    await DB.put('stores', state.store.id, doc);
    touchRecent(state.store.id);
    state.saving.last = Date.now();
    for (const a of state.staleAssets.splice(0)) if (a !== state.map.asset) { try { await DB.del('blobs', a); } catch (e) { /* an orphaned picture is harmless */ } }
    askPersist();
  } catch (e) {
    state.saving.err = e && e.name === 'QuotaExceededError' ? 'this phone is out of storage space' : (e && e.message) || 'unknown error';
  }
  state.saving.busy = false; setSaveState(); refreshSaveNote();
  if (state.saving.again) { state.saving.again = false; saveStore(); }
  else listStores();
}
function refreshSaveNote() { if (viewKind() === 'edit' && state.step === 'save') renderPanel(); }
let storeList = null;
async function listStores() {
  try {
    const all = await DB.all('stores'), recent = recentIds();
    storeList = all.map(([id, d]) => ({ id, name: String(d.name || 'Unnamed store'), saved: +d.saved || 0, built: +(d.map && d.map.built) || +d.saved || 0,
      codes: d.kind === 'sams' ? new Set((d.codes || []).map(r => aisleOf(r[0]))).size : (d.codes || []).length, doors: (d.doors || []).length, thumb: typeof d.thumb === 'string' && d.thumb.startsWith('data:image/') ? d.thumb : '', sample: !!d.sample }))
      .sort((a, b) => { const ra = recent.indexOf(a.id), rb = recent.indexOf(b.id); return (ra < 0 ? 1e9 : ra) - (rb < 0 ? 1e9 : rb) || b.saved - a.saved; });
  } catch (e) { storeList = []; storageNote = 'This browser is not letting the app save anything. Private browsing can do that.'; }
  if (viewKind() === 'page') renderPage();
}
let storageNote = '';
async function loadImage(src) { const img = new Image(); img.src = src; await img.decode(); return img; }
async function openStore(id, { tab = 'shop', step = 'codes' } = {}) {
  flushSave();
  try {
    const d = await DB.get('stores', id);
    if (!d) { flash('That map is gone'); listStores(); return false; }
    const b = d.map && d.map.asset ? await DB.get('blobs', d.map.asset) : null;
    if (!b) { flash('This map has no saved picture'); return false; }
    const url = URL.createObjectURL(new Blob([b.buf], { type: b.type || 'image/png' }));
    const img = await loadImage(url);
    let src = img, asset = d.map.asset, cleaned = 0;
    if (!d.map.clean) {                         // maps made before leftover zoom buttons were removed
      try { const c = canvasOf(img.naturalWidth, img.naturalHeight); c.getContext('2d').drawImage(img, 0, 0); cleaned = cleanButtons(c); if (cleaned) { src = c; asset = null; } } catch (e) { cleaned = 0; }
    }
    if (state.mode !== 'pan') { state.mode = 'pan'; cv.style.cursor = 'grab'; }
    setMap({ src, w: +d.map.w || img.naturalWidth, h: +d.map.h || img.naturalHeight, asset, clean: 1, built: +d.map.built || +d.saved || 0, url });
    if (cleaned) state.staleAssets.push(d.map.asset);
    state.marks = deserialize(d); state.store = { id, name: String(d.name || ''), thumb: d.thumb || '', sample: !!d.sample }; state.undo = [];
    composeMap();
    const re = upgradeBlocks();
    state.build = null; state.shots = []; state.saving = { busy: false, again: false, last: +d.saved || 0, err: '' };
    touchRecent(id);
    if (tab === 'maps') { state.editing = true; state.step = step; state.tab = 'maps'; }
    else { state.editing = false; state.tab = 'shop'; }
    try { history.replaceState(null, '', '#' + state.tab); } catch (e) { /* no matter */ }
    $('#empty').style.display = 'none';
    state.view.auto = true;
    renderAll(); fit();
    if (cleaned) flash(`Removed ${cleaned} leftover zoom button${cleaned === 1 ? '' : 's'} from the map`);
    if (re || !d.map.clean) scheduleSave(true);
    return true;
  } catch (e) { flash('Could not open that map'); return false; }
}
function closeStore() {
  flushSave();
  setMap(null); state.marks = blankMarks(); state.store = { id: null, name: '', thumb: '' }; state.build = null; state.shots = []; state.undo = [];
  state.saving = { busy: false, again: false, last: 0, err: '' }; state.editing = false; state.view.auto = true;
  $('#empty').style.display = '';
}
function newMap() { closeStore(); state.editing = true; state.step = 'map'; state.tab = 'maps'; try { history.replaceState(null, '', '#maps'); } catch (e) { /* no matter */ } renderAll(); $('#main').scrollTop = 0; }
function askDialog(title, text, okText, onOk, cancelText = 'Cancel', okCls = 'btn danger') {
  const body = $('#dialogBody'), dlg = $('#dialog'); body.classList.remove('big');
  body.replaceChildren(el('h3', { text: title }), el('p', { text }),
    el('div', { cls: 'row' }, el('button', { cls: okCls, text: okText, on: { click: () => { dlg.classList.remove('on'); onOk(); } } }),
      el('button', { cls: 'btn alt', text: cancelText, on: { click: () => dlg.classList.remove('on') } })));
  dlg.classList.add('on');
  const first = body.querySelector('button'); if (first) first.focus();
}
function hasMarks() {
  const m = state.marks;
  return !!state.map && (m.doors.length > 0 || m.blocks.some(b => b.start) || Object.values(m.zones.cells).some(s => s.size) || Object.values(m.lines).some(l => l.length) || m.codes.some(r => r.st === 'u'));
}
function confirmRebuild() {
  askDialog('Build the map again?', 'The new map replaces this one, and the marks you made on it (doors, sections, displays and codes you placed) start over.', 'Build again', buildMap, 'Keep this map', 'btn');
}
async function deleteStore(id, name) {
  askDialog(`Delete ${name || 'this map'}?`, 'This removes the map and all its marks from this phone. Share the map file first if you might want it back.', 'Delete', async () => {
    try {
      const d = await DB.get('stores', id);
      await DB.del('stores', id);
      if (d && d.map && d.map.asset) { try { await DB.del('blobs', d.map.asset); } catch (e) { /* an orphaned picture is harmless */ } }
      try { localStorage.removeItem('sfs-order-' + id); } catch (e) { /* no matter */ }
    } catch (e) { flash('Delete failed'); return; }
    if (state.store.id === id) { closeStore(); renderAll(); draw(); }
    flash('Deleted'); listStores();
  }, 'Keep it');
}
function confirmDelete() { deleteStore(state.store.id, state.store.name); }
const blobToDataUrl = b => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => rej(r.error); r.readAsDataURL(b); });
async function mapFileFor(id) {
  const d = await DB.get('stores', id);
  if (!d) throw new Error('That map is gone');
  const b = await DB.get('blobs', d.map.asset);
  if (!b) throw new Error('This map has no saved picture');
  const { thumb, sample, ...rest } = d;
  rest.map = { ...rest.map, asset: null };
  const json = JSON.stringify({ ...rest, mapImage: await blobToDataUrl(new Blob([b.buf], { type: b.type || 'image/png' })), exported: Date.now() });
  return { name: d.name || 'Store', json };
}
function downloadBlob(blob, filename) {
  const a = el('a', { href: URL.createObjectURL(blob), download: filename });
  document.body.append(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
}
// Phones share some file types and not others, so try the map file as JSON, then as text, then save it
async function shareMap(id) {
  let f;
  try { f = await mapFileFor(id); } catch (e) { flash(e.message || 'Could not make the map file'); return; }
  const base = slug(f.name) + '-map';
  for (const [ext, type] of [['json', 'application/json'], ['txt', 'text/plain']]) {
    const file = new File([f.json], `${base}.${ext}`, { type });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: `${f.name} map` }); return; }
      catch (e) { if (e && e.name === 'AbortError') return; }
    }
  }
  downloadBlob(new Blob([f.json], { type: 'application/json' }), `${base}.json`);
  flash('Map file saved to your downloads');
}
async function shareOpenMap() {
  if (!state.store.id || !state.map.asset) { await saveStore(); }
  if (state.store.id) shareMap(state.store.id);
}
async function exportPng() {
  if (!state.map) return;
  try { downloadBlob(await toBlob(mapCanvas()), slug(state.store.name) + '-map.png'); flash('Map picture saved'); }
  catch (e) { flash('Could not save the picture'); }
}
async function importText(text, { to = 'shop', sample = false } = {}) {
  let d;
  try { d = JSON.parse(text); } catch (e) { flash("That file isn't a map file"); return false; }
  if (!d || !Array.isArray(d.codes) || typeof d.mapImage !== 'string' || !/^data:image\/(png|jpeg|webp);base64,/.test(d.mapImage)) { flash("That file isn't a map file from this app"); return false; }
  try {
    const img = await loadImage(d.mapImage);
    const c = canvasOf(img.naturalWidth, img.naturalHeight); c.getContext('2d').drawImage(img, 0, 0);
    if (!d.map || !d.map.clean) { try { cleanButtons(c); } catch (e) { /* cosmetic */ } }
    closeStore();
    setMap({ src: c, w: c.width, h: c.height, asset: null, clean: 1, built: +(d.map && d.map.built) || +d.saved || Date.now() });
    state.marks = deserialize(d); state.store = { id: null, name: String(d.name || (sample ? 'Sample store' : '')), thumb: '', sample }; state.undo = []; state.build = null;
    composeMap();
    upgradeBlocks();
    state.saving = { busy: false, again: false, last: 0, err: '' };
    $('#empty').style.display = 'none';
    await saveStore();
    state.view.auto = true;
    if (to === 'maps') { state.editing = false; setTab('maps'); flash(`Added ${state.store.name || 'the map'}`); }
    else { state.editing = false; setTab('shop'); fit(); }
    return true;
  } catch (e) { flash('Could not read that map file'); return false; }
}
async function importFile(file, opts) { try { return await importText(await file.text(), opts); } catch (e) { flash('Could not read that file'); return false; } }
function importBtn(text, opts = {}, cls = 'btn alt') {
  return el('label', { cls: cls + ' file' }, text, el('input', { type: 'file', accept: '.json,.txt,application/json,text/plain', 'aria-label': text, on: { change: e => { const f = e.target.files[0]; e.target.value = ''; if (f) importFile(f, opts); } } }));
}
async function openSample(to = 'shop') {
  const have = (storeList || []).find(s => s.sample);
  if (have) return openStore(have.id, { tab: to === 'maps' ? 'maps' : 'shop' });
  try {
    flash('Loading the sample store');
    const r = await fetch('sample/sample-store.json');
    if (!r.ok) throw new Error('missing');
    return importText(await r.text(), { to, sample: true });
  } catch (e) { flash('Could not load the sample store'); return false; }
}

// ---------- the Shop and Maps pages ----------
const fmtDate = t => t ? new Date(t).toLocaleDateString([], { month: 'short', day: 'numeric', year: new Date(t).getFullYear() === new Date().getFullYear() ? undefined : 'numeric' }) : '';
function storeCard(s, actions) {
  return el('div', { cls: 'storecard' + (s.id === state.store.id ? ' current' : '') },
    el('button', { cls: 'pick', 'aria-label': `Shop at ${s.name}`, on: { click: () => openStore(s.id, { tab: 'shop' }) } },
      s.thumb ? el('img', { cls: 'thumb', src: s.thumb, alt: '' }) : el('div', { cls: 'thumb' }),
      el('b', { text: s.name }), el('span', { cls: 'meta', text: `${s.sample ? 'Sample, made-up store' : 'Map made ' + fmtDate(s.built)} · ${s.codes} aisles` })),
    actions ? el('div', { cls: 'row' }, ...actions) : null);
}
// What 2.0 changed, shown once to drivers who used an earlier version (they have a map of their own)
function seenVersion() { try { return localStorage.getItem('sfs-seen') || ''; } catch (e) { return APP_VERSION; } }
function markSeen() { try { localStorage.setItem('sfs-seen', APP_VERSION); } catch (e) { /* no matter */ } }
function whatsNew() {
  if (seenVersion().split('.')[0] === APP_VERSION.split('.')[0]) return null;
  const card = el('div', { cls: 'card whatsnew' }, el('h3', { text: `New in version ${APP_VERSION}` }),
    el('ul', {}, el('li', { text: 'A cleaner look, with the route summed up at a glance: stops, walking saved and time left.' }),
      el('li', { text: 'Find the route stays on screen while you check the items.' }),
      el('li', { text: 'A finish card with how the order went, and a buzz on each check (you can turn that off in Settings).' }),
      el('li', { text: 'Your maps, orders and settings carried over as they were.' })),
    el('div', { cls: 'row' }, el('button', { cls: 'btn alt small', text: 'Got it', on: { click: () => { markSeen(); card.remove(); } } })));
  return card;
}
function pageShop() {
  const out = [];
  if (storageNote) out.push(el('div', { cls: 'card warn' }, el('p', { text: storageNote })));
  out.push(offlineNote());
  if (storeList === null) { out.unshift(el('div', { cls: 'card hero' }, el('h1', { text: 'Start a shop' }))); out.push(el('p', { text: 'Loading your maps' })); return out; }
  const real = storeList.filter(s => !s.sample);
  if (!real.length) {                        // a first visit, or only the sample so far: what the app does, in three steps
    markSeen();
    out.unshift(el('div', { cls: 'card hero' }, el('h1', { text: 'Shop the order, walk less' }),
      el('p', { text: 'Turns a Spark order into the shortest walk through your store. Free, works with no signal, and nothing leaves your phone.' })));
    const sample = storeList.find(s => s.sample);
    out.push(el('div', { cls: 'card welcome' }, el('h2', { text: 'How it works' }),
      el('ol', {}, el('li', {}, el('span', {}, el('b', { text: 'Map your store once' }), 'Screenshots of the store map in the Walmart app, then a few taps. About 10 minutes, or open a map file another driver shared.')),
        el('li', {}, el('span', {}, el('b', { text: 'Screenshot the order' }), "Spark's Shopping Preview, one long scrolling shot or a few that overlap.")),
        el('li', {}, el('span', {}, el('b', { text: 'Follow the route' }), 'Aisle and section in big type, one item at a time. Tap Got it and go.'))),
      el('div', { cls: 'row' }, sample ? el('button', { cls: 'btn go', text: 'Open the sample store', on: { click: () => openStore(sample.id, { tab: 'shop' }) } })
          : el('button', { cls: 'btn go', text: 'Try the sample store', on: { click: () => openSample('shop') } }),
        el('button', { cls: 'btn', text: 'Make a map', on: { click: newMap } })),
      el('div', { cls: 'links' }, importBtn('Open a map file', {}, 'linkbtn'), el('button', { cls: 'linkbtn', text: 'Step-by-step help', on: { click: () => openHelp('start') } }))));
    return out;
  }
  out.unshift(el('div', { cls: 'card hero' }, el('h1', { text: 'Start a shop' }),
    el('p', { text: "Pick the store you're shopping at, add screenshots of the order, and follow the shortest walk through the aisles." })));
  const news = whatsNew(); if (news) out.push(news);
  out.push(el('h2', { text: 'Which store?' }), el('div', { cls: 'stores' }, ...storeList.map(s => storeCard(s))));
  out.push(el('div', { cls: 'row' }, el('button', { cls: 'btn alt', text: 'Make a map for another store', on: { click: newMap } }), importBtn('Open a map file')));
  out.push(pastOrdersBox(null));
  return out;
}
function pageMaps() {
  const out = [el('h1', { text: 'Store maps' }),
    el('p', { text: 'Maps live on this phone. Share a map file to back one up or to give it to another driver.' }),
    el('div', { cls: 'row' }, el('button', { cls: 'btn go', text: 'New map', on: { click: newMap } }), importBtn('Open a map file', { to: 'maps' }))];
  if (storageNote) out.push(el('div', { cls: 'card warn' }, el('p', { text: storageNote })));
  out.push(offlineNote());
  if (state.map && !state.store.id) out.push(el('div', { cls: 'card' }, el('b', { text: 'A map in progress' }), el('p', { text: state.build && state.build.running ? 'Still building.' : 'Not saved yet.' }),
    el('div', { cls: 'row' }, el('button', { cls: 'btn', text: 'Continue', on: { click: () => go(state.step || 'map') } }))));
  if (state.shots.length && !state.map) out.push(el('div', { cls: 'card' }, el('b', { text: `${state.shots.length} screenshots added, map not built yet` }),
    el('div', { cls: 'row' }, el('button', { cls: 'btn', text: 'Continue', on: { click: () => go('map') } }))));
  if (storeList === null) out.push(el('p', { text: 'Loading' }));
  else if (!storeList.length) out.push(el('p', { text: 'No maps yet.' }));
  else out.push(el('div', { cls: 'stores' }, ...storeList.map(s => storeCard(s, [
    el('button', { cls: 'btn small', text: 'Shop here', on: { click: () => openStore(s.id, { tab: 'shop' }) } }),
    el('button', { cls: 'btn alt small', text: 'Edit', on: { click: () => openStore(s.id, { tab: 'maps', step: 'codes' }) } }),
    el('button', { cls: 'btn alt small', text: 'Share', on: { click: () => shareMap(s.id) } }),
    el('button', { cls: 'btn danger small', text: 'Delete', 'aria-label': `Delete ${s.name}`, on: { click: () => deleteStore(s.id, s.name) } })]))));
  if (storeList && !storeList.some(s => s.sample)) out.push(el('button', { cls: 'linkbtn', text: 'Add the made-up sample store to try things out', on: { click: () => openSample('maps') } }));
  const usage = el('p', { cls: 'fine' }); out.push(usage);
  if (navigator.storage && navigator.storage.estimate) navigator.storage.estimate().then(e => { if (e && e.usage) usage.textContent = `This app is using about ${Math.max(1, Math.round(e.usage / 1e6))} MB on this phone.`; }).catch(() => {});
  return out;
}
// ---------- messages ----------
let flashTimer = 0;
function flash(msg) {
  const h = $('#hint');
  if (state.mode !== 'pan') { renderHint(); }
  const t = el('div', { cls: 'hint on', text: msg, role: 'status', style: 'top:auto;bottom:10px;right:10px' });
  viewer.append(t); clearTimeout(flashTimer);
  flashTimer = setTimeout(() => t.remove(), 2600);
  setTimeout(() => t.remove(), 2700);
}

// ---------- help ----------
function openHelp(section) { setTab('help'); const t = document.getElementById('help-' + section); if (t) setTimeout(() => t.scrollIntoView({ block: 'start' }), 30); }
let helpSeen = null;
function helpVideo(name, label) {
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const v = el('video', { src: `help/${name}.mp4`, muted: true, loop: true, playsinline: true, preload: still ? 'metadata' : 'none', 'aria-label': label, controls: still ? true : undefined, width: 360, height: 702 });
  v.muted = true;
  if (!still && 'IntersectionObserver' in window) helpSeen.observe(v);
  return v;
}
// Small drawings for the help page, made here so they stay crisp and follow light and dark mode
const HELP_ART = {
  item: `<svg viewBox="0 0 360 200" role="img" xmlns="http://www.w3.org/2000/svg" font-family="system-ui,sans-serif">
    <rect x="6" y="6" width="348" height="112" rx="12" fill="var(--card)" stroke="var(--line)"/>
    <rect x="20" y="20" width="70" height="80" rx="8" fill="#e9d9b8"/><rect x="34" y="34" width="42" height="46" rx="6" fill="#c8963e"/><text x="55" y="62" text-anchor="middle" font-size="9" font-weight="700" fill="#fff">PB</text>
    <circle cx="28" cy="96" r="11" fill="#f5c542"/><text x="28" y="100" text-anchor="middle" font-size="12" font-weight="800" fill="#3d2c00">A</text>
    <text x="104" y="40" font-size="14" font-weight="600" fill="currentColor">Great Value Creamy Peanut</text>
    <text x="104" y="58" font-size="14" font-weight="600" fill="currentColor">Butter, 40 oz</text>
    <text x="104" y="84" font-size="14" fill="#2f6fd6">Aisle A13 | Section 22</text>
    <text x="104" y="106" font-size="13" fill="currentColor" opacity=".7">$5.48</text><text x="340" y="106" text-anchor="end" font-size="13" fill="currentColor" opacity=".7">qty 1</text>
    <path d="M140 92 L120 150" stroke="#e8590c" stroke-width="2.5" fill="none"/><path d="M214 92 L232 150" stroke="#e8590c" stroke-width="2.5" fill="none"/><path d="M28 110 L28 150" stroke="#e8590c" stroke-width="2.5" fill="none"/>
    <rect x="6" y="150" width="56" height="40" rx="10" fill="#e8590c"/><text x="34" y="168" text-anchor="middle" font-size="11" fill="#fff">order</text><text x="34" y="183" text-anchor="middle" font-size="13" font-weight="800" fill="#fff">A</text>
    <rect x="80" y="150" width="90" height="40" rx="10" fill="#e8590c"/><text x="125" y="168" text-anchor="middle" font-size="11" fill="#fff">aisle</text><text x="125" y="183" text-anchor="middle" font-size="14" font-weight="800" fill="#fff">A13</text>
    <rect x="188" y="150" width="90" height="40" rx="10" fill="#e8590c"/><text x="233" y="168" text-anchor="middle" font-size="11" fill="#fff">section</text><text x="233" y="183" text-anchor="middle" font-size="14" font-weight="800" fill="#fff">22</text>
    <text x="292" y="176" font-size="12" fill="currentColor" opacity=".75">what the</text><text x="292" y="190" font-size="12" fill="currentColor" opacity=".75">app reads</text>
  </svg>`,
  shelf: `<svg viewBox="0 0 360 210" role="img" xmlns="http://www.w3.org/2000/svg" font-family="system-ui,sans-serif">
    <text x="180" y="16" text-anchor="middle" font-size="12" fill="currentColor" opacity=".75">walkway in front of aisle A13</text>
    <rect x="20" y="78" width="320" height="56" rx="4" fill="#cfd4dc"/><line x1="20" y1="106" x2="340" y2="106" stroke="#9aa3b0" stroke-width="1.5" stroke-dasharray="4 3"/>
    <text x="180" y="111" text-anchor="middle" font-size="15" font-weight="800" fill="#1f2937">A13</text>
    ${Array.from({ length: 8 }, (_, i) => `<line x1="${20 + 40 * (i + 1)}" y1="78" x2="${20 + 40 * (i + 1)}" y2="90" stroke="#9aa3b0"/>`).join('')}
    <circle cx="36" cy="66" r="11" fill="#d29922"/><text x="36" y="70" text-anchor="middle" font-size="12" font-weight="800" fill="#fff">1</text>
    <text x="54" y="70" font-size="11" fill="currentColor" opacity=".8">section 1 end (you tap it)</text>
    <text x="330" y="70" text-anchor="end" font-size="11" fill="currentColor" opacity=".8">24</text>
    <path d="M60 52 H300" stroke="currentColor" stroke-opacity=".45" stroke-width="1.5" marker-end="url(#arr)" fill="none"/>
    <defs><marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0 L10 5 L0 10 z" fill="currentColor" fill-opacity=".45"/></marker></defs>
    <g transform="translate(290 24)"><path d="M0 18 C-9 6 -8 -4 0 -4 C8 -4 9 6 0 18 Z" fill="#e8590c"/><circle cx="0" cy="3" r="3.4" fill="#fff"/></g>
    <text x="290" y="96" text-anchor="middle" font-size="10" fill="#1f2937">22</text>
    <text x="40" y="98" font-size="10" fill="#374151">A13 side</text><text x="40" y="126" font-size="10" fill="#374151">A14 side (back)</text>
    <text x="180" y="158" text-anchor="middle" font-size="12" fill="currentColor" opacity=".75">walkway in front of aisle A14</text>
    <text x="180" y="190" text-anchor="middle" font-size="12" fill="currentColor">The pin is your stop for A13, section 22.</text>
  </svg>`,
};
function pageHelp() {
  if (helpSeen) helpSeen.disconnect();
  if ('IntersectionObserver' in window) helpSeen = new IntersectionObserver(es => es.forEach(e => {
    const v = e.target;
    if (e.isIntersecting) { if (v.preload === 'none') v.preload = 'auto'; v.play().catch(() => {}); } else v.pause();
  }), { threshold: 0.4 });
  const sec = (id, title, ...kids) => el('section', { id: 'help-' + id }, el('h2', { text: title }), ...kids);
  const p = (...k) => el('p', {}, ...k), b = t => el('b', { text: t });
  const li = (...k) => el('li', {}, ...k);
  const fig = (src, alt, cap) => el('figure', {}, el('img', { cls: 'art', src, alt, loading: 'lazy' }), el('figcaption', { text: cap }));
  const art = (svg, label) => { const f = el('figure', { cls: 'helpart' }); f.innerHTML = svg; f.firstElementChild.setAttribute('aria-label', label); return f; };   // our own drawings, never user content
  const step = (n, title, text, clip, label) => el('div', { cls: 'step' },
    el('div', {}, el('h3', {}, el('span', { cls: 'n', text: String(n) }), title), ...[].concat(text).map(t => p(t))),
    clip ? helpVideo(clip, label) : null);
  const parts = [['start', 'How it works'], ['finds', 'How items are found'], ['words', 'Words'], ['install', 'Install'], ['mapshots', 'Map screenshots'], ['setup', 'Making a map'], ['order', 'Order screenshots'],
    ['shop', 'Shopping'], ['share', 'Sharing maps'], ['fixes', 'Fixes'], ['privacy', 'Privacy and terms']];
  const smooth = () => matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
  return [el('div', { cls: 'help' },
    el('h1', { text: 'Help' }),
    p("Shop Better plans the shortest walk through a Walmart store for a Spark order. You set up each store once; after that, every order is a few screenshots."),
    el('nav', { cls: 'helpnav', 'aria-label': 'Help topics' }, ...parts.map(([id, t]) => el('button', { type: 'button', text: t, on: { click: () => document.getElementById('help-' + id).scrollIntoView({ block: 'start', behavior: smooth() }) } }))),

    sec('start', 'How it works',
      el('ol', {},
        li(b('Make a map of the store, once. '), "Screenshot the store map in the Walmart app and the app joins the pictures into one map. Then you answer a few questions about the store, like where the doors are. Plan on 10 to 15 minutes. If another driver already made a map of your store, open the map file they send you instead."),
        li(b('Screenshot each order. '), "In Spark's Shopping Preview, take screenshots that cover the whole item list."),
        li(b('Follow the route. '), "The app reads where each item is, puts it on the map and orders the stops so you walk as little as possible. Check items off as you grab them.")),
      p('All of it happens on your phone. Screenshots are read on the phone and never uploaded, and maps stay on the phone until you share one.')),

    sec('finds', 'How the app finds an item',
      p("Everything comes from two places: the aisle and section Spark lists for each item, and the store map you made. Here is one made-up item followed from start to finish."),
      art(HELP_ART.item, 'A sample item from a Spark Shopping Preview: Great Value Creamy Peanut Butter, 40 oz, Aisle A13, Section 22, with an orange order letter A. Arrows point from the aisle and section to the values the app reads.'),
      el('ol', {},
        li(b('It reads the order. '), "From each item in your order screenshots, the app reads the name, the aisle (A13), the section (22), the order letter on batch orders, and whether it's tagged Perishable. It also keeps the item's photo so you know what you're looking for."),
        li(b('It finds the aisle on your map. '), "Walmart's map prints a label on each shelf, but only odd numbers: A11, A13, A15. Each shelf has two sides, and the even number is the other side, so A14 is the back of the A13 shelf. A few shelves break that rule, like ones along an outside wall; the Even aisles step catches those."),
        li(b('It finds the section along the aisle. '), "Sections count from one end of the shelf to the other, about 4 feet each. The map doesn't say which end is section 1, so you tap it once in the Sections step. Section 22 then lands about 22 sections along from that end."),
        li(b('It sends you to the floor in front of it. '), "The stop is the spot in the walkway facing that section, on the side the aisle faces.")),
      art(HELP_ART.shelf, 'Top-down view of one shelf. The map label A13 sits on it. Its top side is aisle A13, numbered 1 to 24 from the left end, marked as section 1. The bottom side is aisle A14. A pin in the walkway above marks section 22 of A13.'),
      p("When the app is unsure, it says so: an aisle it can't find goes under Not on the route, and a section past the end of the shelf gets a note on its stop. If an item isn't where the app sent you, tap More, then Not here?, and tap where it really was. The app remembers that spot for that aisle and section from then on.")),

    sec('words', 'Words used in the app',
      el('dl', { cls: 'glossary' },
        el('dt', { text: 'Aisle label' }), el('dd', { text: 'The number printed on a shelf on the store map, like A13. Walmart only prints odd numbers.' }),
        el('dt', { text: 'Aisle' }), el('dd', { text: 'One side of a shelf, the way Spark lists it: A13 is one side, A14 the other.' }),
        el('dt', { text: 'Section' }), el('dd', { text: 'A stretch of shelf about 4 feet long. Spark gives each item one: Aisle A13, Section 22.' }),
        el('dt', { text: 'Section 1 end' }), el('dd', { text: "Which end of a shelf the sections count from. You tap it once per shelf when making the map." }),
        el('dt', { text: 'Display code' }), el('dd', { text: 'Items on pallets and end displays are listed as codes like GR1 or FT2 instead of an aisle. Each number is its own place, so you paint GR1 and GR2 separately.' }),
        el('dt', { text: 'Stop' }), el('dd', { text: 'A spot on the route. Items at the same spot share a stop, and the bar at the top shows them one at a time.' }),
        el('dt', { text: 'Door' }), el('dd', { text: 'An entrance you mark on the map. Routes start at one and end at one, so checkout is counted on the way out.' }))),

    sec('install', 'Put it on your home screen',
      p("Added to the home screen, it opens like an app. On the first visit it downloads everything it needs to work with no signal, about 11 MB, once. Keep it open on Wi-Fi or data until Settings, under Working with no signal, says Ready. After that, building maps, reading orders and routes all work in airplane mode."),
      el('ul', {},
        li(b('iPhone: '), 'in Safari, tap Share, then Add to Home Screen.'),
        li(b('Android: '), 'in Chrome, tap the three-dot menu, then Install app or Add to Home screen.')),
      p("Maps are kept in your browser's storage, so clearing website data deletes them. Share each map to yourself now and then as a backup. On iPhone, the home screen app and Safari keep separate storage, so add it to the home screen before you make maps. Safari can also clear a site's data after a few weeks unused; the home screen app is not affected.")),

    sec('mapshots', 'Taking the map screenshots',
      fig('help/map-shots.svg', 'A store floor plan with a phone-sized window moving across it in rows. Each screenshot overlaps the one before by about a third.', 'Work across the store in rows. Each screenshot shares about a third with the one beside it.'),
      el('ol', {},
        li('Open the store map for your store in the Walmart app.'),
        li(b('Zoom in '), 'until aisle labels like A13 and B3 are easy to read. Keep that same zoom for every screenshot.'),
        li(b('Start in a corner '), 'and work across in rows, like reading a page. Overlap each screenshot with the last one by about a third. The app joins them by the aisle labels they share.'),
        li(b('Get the edges. '), 'Include a little white space past the outer walls all the way around, so the app can tell the whole store is covered.')),
      p('Most stores take 6 to 12 screenshots. Leftover zoom buttons and the blue item pin are painted out for you, and a zoomed-out overview shot is skipped.')),

    sec('setup', 'Making a map, step by step',
      p("On the Maps tab, tap New map. Each step fits on one screen: the map on top, what to do under it, and an orange button at the bottom that moves you on. The numbers across the top jump to any step, and a step with nothing left to answer gets a green check."),
      step(1, 'Screenshots', ['Choose your map screenshots and tap Build the map. The app joins them into one picture and reads every aisle label it can. It takes a minute or two, so keep the screen on.', "If it warns that part of the store may be missing, tap Show me. If something really is missing, add a screenshot of it. If your screenshots do cover the whole store, tap Looks good and carry on."]),
      el('div', { id: 'help-labels' }),
      step(2, 'Fill in', ["Screenshots can miss part of the store when Spark won't scroll that far: the wall along the top, or a strip by the registers. This step checks the map's edges. Where the floor runs off the screenshots, or into a blank stretch, instead of meeting a wall, it's outlined in red with where it is and about how long.", "Add screenshots that show it if you can. If you can't, tap That's as far as Spark goes, and fill it in yourself: Add room puts about 30 feet of blank space on a side, and the Floor and Wall brushes paint in what you know is there. Then add the aisles in that stretch: in Aisle labels for a Walmart map, or with Add it to the map when an order has one at Sam's Club.", 'You can come back to Fill in any time, from Edit on the map.']),
      step(3, 'Aisle labels', ["Every aisle label the app read from your screenshots gets a red dot placed right on top of it. That shows you where aisles were found, and makes the ones that weren't easy to spot: a shelf with no red dot is an aisle the app missed. Why it matters: an aisle with no dot isn't on the map, so its items can't be routed.", "If the app saw that a label should exist but couldn't read where it is (it found A5 and A9 but not A7), it asks you to place it: tap Place A7, then tap that label on the map. It gets a blue dot, for one you placed yourself."], 'clip-codes', 'Placing a missed aisle label: tap Place A7, then tap its spot on the map'),
      el('div', { cls: 'step' }, el('div', {}, el('h3', {}, 'Shelves with no label'),
        p("Once every label is placed, the app outlines in red any long shelf that still has no dot. Those are usually aisles it never read at all, like the last one in a row. Tap Show them on the map, then One by one, and type the aisle number for each one that is an aisle. Counters and fixtures that aren't aisles: tap None are aisles and they're cleared."),
        p("The Dots button by the map hides the dots for a moment, so you can read the labels underneath them.")),
        helpVideo('clip-unlabeled', 'Naming a shelf the app outlined in red because it had no label')),
      step(4, 'Even aisles', ['The map only shows odd aisle numbers, so the app assumes each even aisle is the other side of the shelf before it: A14 is the back of A13. That is right for most aisles. It asks only about the ones where it might be wrong: a shelf along an outside wall (it has no back side) and the AC cooler stations. The odd shelf in question is outlined in gold.', "Answer On the back, Its own shelf, or No D2 if that aisle doesn't exist. For Its own shelf, drag a box over where the aisle really is, then tap which end is section 1. Why it matters: if the app guesses wrong, every item in that aisle sends you to the wrong side of the store.", "If some other even aisle turns out to be somewhere else, open Another even aisle is somewhere else at the bottom of the step, type it and draw it."], 'clip-backs', 'Checking even aisles: one is on the back, one is a shelf of its own drawn with a box'),
      step(5, 'Doors', ['Tap each entrance you might walk in through; each gets a green ring. Routes start at a door and end at a door, so the walk to checkout is counted too. Tap a door again to remove it.', "Optional, for Walmart maps: box each self-checkout area, and give its hours if it isn't always open. Spark orders are cleared at a self-checkout, so the route plans the walk out past one that's open when you'll get there, and picks the door you start from, the order and the door you leave by to suit. Nothing tells you which checkout to use; the line on the map just goes through it. Walmart doesn't publish these hours, and stores often keep the lanes for Spark and Walmart+ open all day while closing the rest early and late, so set them from what you see.", "Optional too: tap each scale in produce. Items priced by the pound are picked up first and weighed together, so the route plans one trip to a scale after the last of them."], 'clip-doors', 'Marking two doors'),
      step(6, 'Displays', ["Some items aren't in an aisle. Spark lists them under display codes like GR1 or FT2: pallets and end displays. Each number is its own place in the store. GR1 can be up front while GR2 is next to the AC coolers, so each one has its own color to paint.", 'Pick a code and paint roughly where it stands. If it runs in a row, paint the row as a strip; the next step asks which end is section 1, and each item goes to its own section along it.', 'Every kind shows 1 and 2, because a kind with a 1 usually has a 2. Paint only the ones your store has. If an order shows a higher number, like GR3, it appears in the list too.', 'This step is optional, but an item whose display isn\'t painted shows under Not on the route.'], 'clip-displays', 'Painting GR1 and GR2 in their own spots'),
      el('div', { id: 'help-sections' }),
      step(7, 'Sections', ["The map shows where each shelf is but not which end its sections count from. The app outlines one shelf at a time; tap the end where section 1 is and it moves to the next. Tiny fixtures are skipped: their items just go to the middle. Produce tables (AP) and pallets like AC are skipped too, since their sections don't say which side an item is on: each is one stop, reached from whichever side is closest. Under More you can switch a kind back to aisle rules.", "Not sure which end? Look up any item from that shelf in the Walmart app. Its section number and map pin show which end the low numbers are. In a hurry? Answer the rest sets every left-right shelf, or every up-down one, in one tap.", "How many sections a shelf has is estimated from its length, about 4 feet each, and raised when an order shows a higher section. If you've counted them in the store, enter the count under Sections in these aisles."], 'clip-sections', 'Answering which end of each shelf is section 1'),
      step(8, 'Finish', 'Check the list. Anything still open has a Fix button. Then tap Shop with this map, and share the map file somewhere safe as a backup.')),

    sec('backs', 'Even aisles',
      p("Walmart's map only prints odd aisle numbers. Most even aisles are the other side of the shelf before them, so the app assumes that. A shelf along an outside wall has no other side, and cooler stations (AC) and the last aisle in a row can break the rule too. When the app gets one wrong, an item can land on the far side of the store, so the Even aisles step asks about those few once."),
      p("Found one mid-shop? On the stop, tap More, then Mark where it is, and tap the spot. That makes it a shelf of its own for every order after.")),

    sec('sams', "Sam's Club maps",
      p("A Sam's Club map labels every section where it sits: F8-3 is aisle F8, section 3, and each side of a shelf row has its own aisle code. The app sees those labels when it builds the map and sends each item to its own section's label, so there are no section ends to answer and no displays to paint. Setup is just Screenshots, Fill in, Section labels and Doors; both sides of every row are labeled, so there are no even aisles to check either."),
      el('ol', {},
        li(b('Screenshots. '), "Open any item's Find Item map in Spark and zoom in until labels like F8-3 are easy to read. Work across in rows as for a Walmart map, overlapping each shot with the last. Stretches with few labels, like the registers or produce, still need to share at least one label with a neighbouring shot."),
        li(b('Edges. '), "Keep the same zoom for every shot; a shot at another zoom is left out. If Spark won't scroll a stretch along a wall into view at that zoom, that stretch is left off the map. The Fill in step finds it: add room there and paint the floor, then add its aisles when an order needs them (next)."),
        li(b('Codes. '), "Not every label needs reading: a section between two labels that were read is placed between them, and one just past the last label read carries on along the row. If an order has an aisle that isn't on the map at all, the route lists it under Not on the route. Tap its Add button (Add F22 to the map, say), then tap where that aisle is. Its items go there from then on, for every order.")),
      p("Sam's Club section boxes are about 8 feet of racking, so walking distances are measured from them.")),

    sec('order', 'Taking the order screenshots',
      fig('help/order-shots.svg', 'Left: one long scrolling screenshot of the whole item list. Right: three screenshots, each sharing a strip of the list with the one before.', 'One long screenshot on Android, or overlapping screenshots on iPhone.'),
      p("Open the order's Shopping Preview in Spark, the list that shows each item's aisle and section. Cover the whole list from the first item to the last."),
      p(b('Android: '), 'take a screenshot, then tap Capture more (Pixel) or the scroll capture button (Samsung) and keep going until the list ends. One long screenshot is the fastest to read.'),
      p(b('iPhone: '), 'take a screenshot, scroll down about two-thirds of a screen, and take the next, until you reach the end. The app finds the overlap and drops the repeats.'),
      p("The A and B letters on batch orders are read too, and each stop shows its letter. The Perishable tag is how the app knows which items are cold. Anything the reader wasn't sure about is marked Check: open Items and fix it before you start.")),

    sec('shop', 'Shopping the route',
      step('', 'From order to route', 'On the Shop tab, pick the store, choose your order screenshots and tap Find the route. The map draws the walk and the list shows the stops in order.', 'clip-shop', 'Reading an order and following the route'),
      el('ul', {},
        li(b('Got it '), 'checks off the item shown in the bar at the top, one at a time in route order, the way Spark asks for them. Tap any stop in the list to check it off out of order, and the undo arrow takes back the last one. When everything is checked off, Done takes you back to the store screen.'),
        li(b('No location '), "Sometimes Spark doesn't know where an item is and shows Item location unavailable. The app says so instead of guessing, and lets you pick for each one: where it goes, Leave for the end (the way Spark does it) or Best guess on the map (tap where you think it is and it's routed like any other stop), and, with either one, Look along the way: it shows first as a heads-up and sits on the bar as Watching for while you shop, so you can check it off wherever it turns up. If you know the aisle, type it in instead."),
        li(b('Split screen with Spark '), "works at any size. In a thin strip the bar is the whole app; tap the map pin to swap the item row for a small map of where it is. The shelf is gold with a tick at each section, a 1 at the end section 1 is counted from and the section count at the other end, and the red dot shows the item's section. It's a quick check that the sections match the store. The ✕ goes back to the plain bar, and the app remembers which one you like."),
        li(b('Mark where A32 is '), "An even aisle is normally the back of the odd one before it (A32 behind A31). A wall has no back, so a wall like a meat department can be an even aisle of its own. If an even aisle's items were somewhere else entirely, tap More, then Mark where A32 is, and tap the end of its real shelf. Every order after that uses it."),
        li(b('Not here? '), "If an item wasn't where the app put it, tap More on its stop, then Not here?, then tap where you found it. The app remembers that spot for that aisle and section in this store and uses it next time.", helpVideo('clip-nothere', 'Fixing an item that was somewhere else: More, Not here?, then tap the spot')),
        li(b("I'm here: plan the rest "), 're-plans from the stop you are standing at, if you went off the route.'),
        li(b('Save for the end '), "is for an item you can't get right now: someone has to bring it down, or it's behind a pallet. Tap ⋯ in the bar (or More on its stop), then Save for the end. It becomes the last stop and the rest is planned again from where you are. Do first does the opposite for a stop."),
        li(b('Mark for review '), "is for an item the app got wrong: the wrong spot, or a route that sent you back and forth. Tap ⋯, then Mark for review, and keep shopping; the route doesn't change. When you tap Done, each marked item comes up with what the app did, a place to say what was wrong, and fixes for the map: which end of the aisle is section 1, painting a display on its own, or tapping where it really was."),
        li(b('Send a report '), "from the review if a fix doesn't cover it or you have an idea. You write what happened and what would be better, then tap Email the report: your email app opens with the file attached and your words filled in, and the address (ShopBetter.ForStrangers@gmail.com) is copied to paste into To. No account needed, and only the app maker sees it. The file holds the map, this order's aisles and sections, the routes and check times. Item names and photos go only if you tick the box."),
        li(b('Produce in order: '), 'At Walmart, the produce tables are done by number (AP1 with AP2, then AP3, AP5…), then the A1 wall, in one go with nothing else in between. The per-pound items are weighed as soon as the last of them is in the cart, even partway through. The route still picks when to do produce and which way along A1 is shorter. Turn it off in Route options or Settings to let the route mix produce in with everything else.'),
        li(b('Weigh produce together: '), "Items Spark prices by the pound (it shows $0.50/lb under them) are weighed at the produce scale. Instead of walking to the scale after each one, Got it puts it in the cart, its tag counts them (Weigh 2/4), and once the last is in, the route goes to the scale: Weighed checks each off in turn. With no scale marked in Doors, you weigh them right after the last one. To change which items get weighed, tap Weigh on an item in the list; that product is remembered. Turn it off in Route options or Settings."),
        li(b('Cart plan: '), "With a batch of two or more orders, the app guesses how much room each takes from the item names and Spark's qty: sizes like 64 fl oz, 2 lb or 12 count, or a typical size when there's none. The smallest order gets the child seat, the next a hand basket (about 24 liters), the biggest the cart. Two about the same size get the seat with a basket, and the cart. Big items, like a case of water or a 40 lb bag, are listed for under the cart. Tap Big on an item to change that; it's remembered for that product. As you shop, the bar shows each item's order letter with where it goes, like A Seat or C Under cart. The guesses are rough, so check them against what you see. Turn it off in Settings."),
        li(b('Route options: '), 'Cold items last keeps items tagged Perishable for the end (change the default in Settings). Start at picks a door, or the best one for this order. End at picks the door you leave by: the one you came in, any door (whichever makes the walk shortest, handy if you park between doors; make it the default in Settings), or one you name. If the map has self-checkout areas, Self-checkout closed right now lets you tap one that is closed today, and the route plans around it.'),
        li(b('During the order: '), 'If the customer adds items, screenshot the list in Spark again and tap Update the list. Items already on your list keep their check marks, new ones are marked New, and the rest of the route is planned again from the last stop you checked off. Replan from where I am does the same from a spot you tap on the map. Changing an item by hand marks the route out of date until you tap Update the route.'),
        li(b('Past orders: '), 'Every order is kept on this phone with its route and the time each stop was checked off. Find them at the bottom of the Shop tab. Save all as a file to back them up or send them to someone.')),
      p("The summary shows how much shorter the route is than walking Spark's list in order.")),

    sec('share', 'Sharing maps',
      p('A map file holds the whole map: the picture, the aisle labels and your answers, including spots you saved with Not here?. Share it from the Maps tab to back it up or to send it to another driver who shops the same store. To use one, tap Open a map file on the Maps or Shop tab.'),
      p('Stores get rearranged. When a map gets out of date, tap Edit on it and redo the step that changed, or make a new map.')),

    sec('fixes', 'If something looks off',
      el('ul', {},
        li(b('An item is in the wrong aisle. '), 'Open Items and compare its aisle and section with your screenshot. If the reading was right and the store is different, use Not here? when you find it.'),
        li(b("The map screenshots didn't line up. "), 'Retake them at one zoom with more overlap, so each pair shares a few aisle labels.'),
        li(b('An aisle is missing from the map. '), "When an order has it, the Shop tab offers Add it to the map: tap where its label would be, at the end of its shelf, and it's saved for every order after. Or edit the map, go to Aisle labels and type it in. Draw its shelf there if the outline looks wrong."),
        li(b("A route won't start where you parked. "), 'Mark that entrance in the Doors step.'))),

    sec('privacy', 'Privacy, terms and credits',
      p(b('Privacy. '), 'No accounts, no ads, no tracking. Screenshots are read on your phone and never sent anywhere. A report goes only where you send it, and holds only what it lists. Maps and orders stay in this browser until you share or delete them; Settings, Delete everything removes it all. The site is hosted on GitHub Pages, which keeps standard server logs of visits.'),
      p(b('Not affiliated. '), 'This is an independent tool made by a driver. It is not made, endorsed or supported by Walmart Inc. or the Spark Driver™ platform. Walmart and Spark Driver are trademarks of their owners.'),
      p(b('No warranty. '), 'Routes and aisle locations are suggestions and can be wrong; follow the store and the Spark app when they disagree. Use it while you shop, never while driving. It is provided as is, without warranty of any kind.'),
      p(b('Credits. '), 'Text reading uses Tesseract.js and the Tesseract English models, under the Apache License 2.0. ',
        el('a', { href: 'https://github.com/Shuper123/shopping-for-strangers-but-better', target: '_blank', rel: 'noopener', text: 'Source code and license notices' }), '.'),
      el('p', { cls: 'fine', text: `Version ${APP_VERSION}` })))];
}

// ---------- settings ----------
function openSettings() {
  const sh = $('#sheet'), body = $('#sheetBody');
  const sw = (key, label, small, after) => el('label', { cls: 'switch' }, el('span', {}, label, small ? el('small', { text: small }) : null),
    el('input', { type: 'checkbox', role: 'switch', checked: settings[key] ? true : undefined, on: { change: e => { settings[key] = e.target.checked; saveSettings(); if (after) after(); } } }));
  const theme = el('div', { cls: 'chips' }, ...[['auto', 'Match phone'], ['light', 'Light'], ['dark', 'Dark']].map(([k, t]) => el('button', { cls: 'chip', 'aria-pressed': String(settings.theme === k), text: t, on: { click: () => { settings.theme = k; saveSettings(); applyTheme(); openSettings(); draw(); } } })));
  body.replaceChildren(
    el('div', { cls: 'row', style: 'justify-content:space-between' }, el('h2', { text: 'Settings' }), el('button', { cls: 'btn alt small', text: 'Close', on: { click: closeSettings } })),
    el('section', {}, el('h3', { text: 'Routes' }),
      sw('anyExit', 'Leave by any door', "Routes can end at a different door than they start, whichever makes the walk shortest. Handy if you park between doors. You can still change it for each order.", () => { if (state.map && !state.order.result) state.order.end = settings.anyExit ? 'any' : 'auto'; }),
      sw('learnSections', 'Learn section counts from orders', "When an order has a higher section number than an aisle is thought to have, that aisle's count goes up to match. It never goes down. End caps (sections 100 and up) are ignored, and a big jump waits for a second order to confirm it.", () => { if (state.order.result) reroute(); }),
      sw('produceLoop', 'Produce in order', 'Walmart produce tables are done by number (AP1, AP2, AP3…), then the A1 wall, in one go with nothing else in between, and items priced by the pound are weighed as soon as the last of them is in the cart. The route still picks when to do produce and which way round A1 is shorter.'),
      sw('weighTogether', 'Weigh produce together', "Items Spark prices by the pound ($0.50/lb) are picked up first, then weighed together in one trip to the scale. Mark the scales in Maps, under Doors. You can still change it for each order, and tap Weigh on an item in the list to change it for that product.", () => setWeighTogether(settings.weighTogether)),
      sw('cartPlan', 'Cart plan', "For a batch of orders, which goes in the child seat, a hand basket or the cart, and what goes under the cart, guessed from the item names.", () => renderPanel()),
      sw('coldLast', 'Cold items last', "Items Spark tags Perishable come at the end of the route. You can still change it for each order.", () => { if (state.map && !state.order.items.length) state.order.cold = settings.coldLast; }),
      sw('awake', 'Keep the screen on while shopping', 'Only while a route is open in the Shop tab.', keepAwake),
      sw('buzz', 'Buzz when you check an item off', 'A short vibration on phones that have one.')),
    el('section', {}, el('h3', { text: 'Look' }), theme),
    el('section', {}, el('h3', { text: 'Working with no signal' }),
      el('p', { cls: 'note', 'data-offline': 'text', text: offlineText() }),
      el('div', { cls: 'row', 'data-offline': 'retry', hidden: offline.state === 'partial' ? undefined : true }, el('button', { cls: 'btn alt small', text: 'Download now', on: { click: () => warmOffline() } }))),
    el('section', {}, el('h3', { text: 'Your data' }),
      el('p', { cls: 'note', text: 'Maps, orders and settings are saved only on this phone. Screenshots are read on the phone and never uploaded. Share a map file to back up a map.' }),
      el('div', { cls: 'row' }, el('button', { cls: 'btn danger small', text: 'Delete everything', on: { click: () => { closeSettings(); askDialog('Delete every map and order?', 'This clears the app from this phone. Maps you shared as files are not affected.', 'Delete everything', wipeAll, 'Keep them'); } } }))),
    el('section', {}, el('h3', { text: 'About' }),
      el('p', { cls: 'note', text: `Shopping for Strangers, but Better. Version ${APP_VERSION}. An independent tool for people who shop orders for others. Not made by, affiliated with or endorsed by Walmart or the Spark Driver™ program.` }),
      el('button', { cls: 'linkbtn', text: 'Privacy, terms and credits', on: { click: () => { closeSettings(); openHelp('privacy'); } } })));
  sh.classList.add('on');
  const c = body.querySelector('button'); if (c) c.focus();
}
function closeSettings() { $('#sheet').classList.remove('on'); }
$('#settingsBtn').addEventListener('click', openSettings);
$('#sheet').addEventListener('click', e => { if (e.target.id === 'sheet') closeSettings(); });
addEventListener('keydown', e => { if (e.key === 'Escape') { closeSettings(); $('#dialog').classList.remove('on'); $('#dialogBody').classList.remove('big'); } });
async function wipeAll() {
  clearTimeout(logTimer); state.order.log = null;       // so a pending save can't bring an order back
  try {
    for (const n of ['stores', 'blobs', 'kv']) for (const [k] of await DB.all(n)) await DB.del(n, k);
    for (const k of Object.keys(localStorage)) if (k.startsWith('sfs-')) localStorage.removeItem(k);
  } catch (e) { flash('Could not clear everything'); }
  closeStore(); storeList = []; setTab('shop'); flash('Cleared');
}

// ---------- keep the screen on while shopping ----------
let wake = null;
async function keepAwake() {
  const want = settings.awake && state.tab === 'shop' && !!state.map && !!(state.order && state.order.result) && document.visibilityState === 'visible';
  try {
    if (want && !wake && navigator.wakeLock) { wake = await navigator.wakeLock.request('screen'); wake.addEventListener('release', () => { wake = null; }); }
    else if (!want && wake) { const w = wake; wake = null; await w.release(); }
  } catch (e) { wake = null; }
}
document.addEventListener('visibilitychange', keepAwake);

// ---------- start ----------
const APP_VERSION = '2.6.2';
loadSettings();
state.order = blankOrder();
{
  const t = location.hash.slice(1).split('-')[0];
  state.tab = ['shop', 'maps', 'help'].includes(t) ? t : 'shop';
}
renderAll();
(async () => {
  await listStores();
  const last = recentIds()[0];
  if (state.tab === 'shop' && last && storeList && storeList.some(s => s.id === last) && !state.map) await openStore(last, { tab: 'shop' });
  if (location.hash.startsWith('#help-')) openHelp(location.hash.slice(6));
})();
if (swOn) {
  navigator.serviceWorker.register('sw.js').catch(() => { /* works without it, just not offline */ });
  // a new version installs in the background; the page already open keeps running the old one until it reloads, so say so
  let had = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (had && !document.querySelector('.updatebar')) document.body.append(el('button', { cls: 'updatebar', text: 'New version ready. Tap to reload', on: { click: () => location.reload() } }));
    had = true;
  });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') navigator.serviceWorker.getRegistration().then(r => r && r.update()).catch(() => {}); });
}
setTimeout(warmOffline, 1200);
addEventListener('online', () => { if (offline.state !== 'ready') warmOffline(); });
window.__sfs = { cartSpots, weighOf, spaceOf, cartPlan, underOf, setUnder, cartCard, checkoutTime, fillAt, openEdges, addRoom, composeMap, shiftAll, floorColor, zonePath, zoneSpots, mapStamp, readerLines, drawGlimpse, zoneKey, displayPalette, zoneColor, buildReport, reportText, logStart, findRoute, quickAddAisle, markItem, finishOrder, saveOrder, orderStats, stepDone, displayCounts, backPairs, shelfRectOf, pixelLink, samsLettering, samsLabels, samsSpot, samsTidy, pxPerFoot, unboxed, turnedLeft, readSams, isSams, wallGaps, unlList, centerOn, toScreen, addCodeAt, readCode, mergeItems, secInfo, secCountFor, learnSections, secDialog, findSeams, paintSeams, cleanSeams, offline, warmOffline, unlabeledShelves, shelfPitch, sectionPx, ASK_LEN, groupLen, sectionAsks, zoneStrips, walkPath, walkFrom, snapCell, state, DB, settings, openStore, closeStore, importText, listStores, getStoreList: () => storeList, serialize, mapFileFor, saveStore, renderAll, setTab, go, findBadges, mapDataUrl: () => mapCanvas().toDataURL('image/png'), stitch, codeTable, detectBlocks, parseOrder, placeItems, getWalkGrid, bestOrder, findRoute, cleanButtons, regroup, measureShelves, blockRect, detectLayout, findLayouts, removePins, findCuts, bandRect, maskRects, bandCanvas, getOcr, readWords, scaled, flatten, codesFromWords, uniqueClean, ocr: () => [ocrB, ocrF] };   // for testing
}
