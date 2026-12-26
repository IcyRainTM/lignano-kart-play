// The worker of the Lignano Kart page: opens the game that is kept on this PC, also without internet. It holds no version
// number and never fetches a game by itself, so a new release does not change it. The game puts new versions there (js/update.js).
const __mod_pagestore = (() => {

// js/pagestore.js - the versions of the game that the web page keeps on this PC. Used in three places with the same code: the
// game itself (js/update.js), the small first page (source/page/index.html) and the worker (source/page/sw.js).
//
// Each version lies in a cache of its own; a note in the state cache says which one is opened:
//   { v: 1, current: { build, file, size, hash }, previous: the same | null, ok, tries, bad }
//   ok: current has started well at least once (then previous is gone)      tries: how often it was opened before that
//   bad: hash of a version that never started: it is not offered by itself again
// Nothing here touches localStorage or IndexedDB, and only caches with our own names are ever deleted: other pages of the
// same address share the storage.

const OURS = 'lignano-kart:', STATE = OURS + 'state', GAME = OURS + 'game:';
const MAX_TRIES = 2;
const MAX_BYTES = 90e6, SILENCE = 30000;                  // (GitHub refuses files over 100 MB); ms without a single byte = cut off
const line = (s, n) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, n) : '');

/** version.json as it came from outside -> a checked copy, or null. */
function readVersion(o) {
  if (!o || typeof o !== 'object' || !Number.isInteger(o.build) || o.build < 1 || o.build > 1e9) return null;
  if (typeof o.file !== 'string' || !/^game-[\w-]{1,60}\.html$/.test(o.file)) return null;
  if (!Number.isInteger(o.size) || o.size < 1 || o.size > MAX_BYTES || typeof o.hash !== 'string' || !/^[0-9a-f]{64}$/.test(o.hash)) return null;
  return { build: o.build, file: o.file, size: o.size, hash: o.hash, date: line(o.date, 20), title: line(o.title, 60), news: (Array.isArray(o.news) ? o.news : []).map((s) => line(s, 80)).filter(Boolean).slice(0, 8) };
}

/** base: the address of the folder, with a slash at the end. env: stand-ins for tests. */
function createPageStore(base, env = globalThis) {
  const { caches, crypto } = env, get = (...a) => env.fetch(...a);
  const locks = env.navigator && env.navigator.locks, own = OURS + new URL(base).pathname + ':';
  const lock = (name, fn) => (locks ? locks.request(own + name, fn) : fn());
  const stateKey = base + '__state', gameKey = base + '__game';
  const nameOf = (v) => GAME + v.build + '-' + v.hash.slice(0, 12);
  const isVersion = (v) => !!v && Number.isInteger(v.build) && typeof v.hash === 'string';

  async function read() {
    try {
      const r = await (await caches.open(STATE)).match(stateKey), o = r && await r.json();
      return o && o.v === 1 && isVersion(o.current) ? { ...o, previous: isVersion(o.previous) ? o.previous : null, tries: o.tries | 0 } : null;
    } catch (e) { return null; }
  }
  const write = async (s) => (await caches.open(STATE)).put(stateKey, new Response(JSON.stringify(s), { headers: { 'Content-Type': 'application/json' } }));
  const kept = async (v) => (v && await caches.has(nameOf(v)) ? (await (await caches.open(nameOf(v))).match(gameKey)) || null : null);

  return {
    state: read,
    /** The version that is opened next, if it is really there. */
    async current() { const s = await read(); return s && await kept(s.current) ? s.current : null; },

    async latest(ms = 8000) {
      const stop = new AbortController(), t = setTimeout(() => stop.abort(), ms);
      try {
        const r = await get(base + 'version.json?t=' + Date.now(), { cache: 'no-store', signal: stop.signal });
        return r.ok ? readVersion(await r.json()) : null;
      } catch (e) { return null; } finally { clearTimeout(t); }
    },

    /** Fetches a version and makes it the one that is opened next. What is there stays untouched until every byte has been
     *  checked. progress(0..1). Rejects with an Error whose `why` is 'stopped' | 'line' | 'wrong' | 'full'. */
    install(v, { progress = () => {}, signal = null } = {}) {
      return lock('update', async () => {
        const fail = (why, e) => Object.assign(new Error('update: ' + why + (e ? ' (' + (e.message || e) + ')' : '')), { why });
        if (signal && signal.aborted) throw fail('stopped');
        const before = await read();
        if (before && (before.current.hash === v.hash || before.current.build > v.build) && await kept(before.current)) { progress(1); return before.current; }      // (another tab was faster)
        const stop = new AbortController(), halt = () => stop.abort();
        if (signal) signal.addEventListener('abort', halt);
        let t = 0; const awake = () => { clearTimeout(t); t = setTimeout(halt, SILENCE); };
        const bytes = new Uint8Array(v.size); let n = 0;
        try {
          awake();
          const r = await get(base + v.file, { cache: 'no-store', signal: stop.signal });
          if (!r.ok) throw new Error('answer ' + r.status);
          for (const from = r.body.getReader(); ;) {
            const { done, value } = await from.read();
            if (done) break;
            awake();
            if (n + value.length > v.size) { halt(); throw fail('wrong'); }
            bytes.set(value, n); n += value.length; progress(n / v.size);
          }
        } catch (e) { throw e.why ? e : fail(signal && signal.aborted ? 'stopped' : 'line', e); } finally { clearTimeout(t); if (signal) signal.removeEventListener('abort', halt); }
        if (n !== v.size) throw fail('line');
        const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
        if (hash !== v.hash) throw fail('wrong');
        if (signal && signal.aborted) throw fail('stopped');
        const next = { build: v.build, file: v.file, size: v.size, hash: v.hash }, name = nameOf(next);
        try {
          await (await caches.open(name)).put(gameKey, new Response(bytes, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': String(n) } }));
          await lock('state', async () => {
            const s = await read(), old = s && await kept(s.current) ? s.current : null;
            await write({ v: 1, current: next, previous: old && old.hash !== next.hash ? old : null, ok: false, tries: 0, bad: '' });
          });
        } catch (e) {
          const s = await read();
          if (!s || s.current.hash !== next.hash) await caches.delete(name).catch(() => {});
          throw fail('full', e);
        }
        return next;
      });
    },

    /** For the worker: the game to open, or null. A version that was opened MAX_TRIES times and never started well gives way
     *  to the one before it. */
    serve() {
      return lock('state', async () => {
        let s = await read();
        if (!s) return null;
        if (!s.ok && s.tries >= MAX_TRIES && await kept(s.previous)) { s = { v: 1, current: s.previous, previous: null, ok: true, tries: 0, bad: s.current.hash }; await write(s).catch(() => {}); }
        const page = await kept(s.current);
        if (!page) return kept(s.previous);
        if (!s.ok) await write({ ...s, tries: s.tries + 1 }).catch(() => {});
        return page;
      });
    },

    /** The running game says that it has started well: the older versions go. Waits for a download that is under way. */
    started(build) {
      return lock('update', () => lock('state', async () => {
        const s = await read();
        if (!s || s.current.build !== build || !await kept(s.current)) return false;
        if (!s.ok) await write({ ...s, ok: true, tries: 0, previous: null });
        for (const name of await caches.keys()) if (name.startsWith(GAME) && name !== nameOf(s.current)) await caches.delete(name);
        return true;
      }));
    },
  };
}

return { MAX_TRIES, readVersion, createPageStore };
})();

const BASE = new URL('./', self.location.href).href, SHELL = 'lignano-kart:shell';
const FILES = ['./', 'manifest.webmanifest', ...[16, 24, 32, 48, 96, 192, 512, 'mask'].map((n) => `icon-${n}.png`)].map((f) => new URL(f, BASE).href);
const pages = __mod_pagestore.createPageStore(BASE, self);

self.addEventListener('install', (e) => e.waitUntil((async () => {
  const c = await caches.open(SHELL);
  for (const f of FILES) { const r = await fetch(f, { cache: 'reload' }); if (!r.ok) throw new Error(f + ' ' + r.status); await c.put(f, r); }
})()));
// (no skipWaiting, no clients.claim: whoever is driving keeps what they have)

async function shell(request, key) {
  try { const r = await fetch(request); if (r.ok) return r; } catch (e) { /* no internet */ }
  return (await (await caches.open(SHELL)).match(key)) || Response.error();
}
self.addEventListener('fetch', (e) => {
  const url = e.request.url.split(/[?#]/)[0];
  if (e.request.method !== 'GET') return;
  if (e.request.mode === 'navigate' && (url === BASE || url === BASE + 'index.html')) e.respondWith(pages.serve().catch(() => null).then((r) => r || shell(e.request, BASE)));
  else if (FILES.includes(url)) e.respondWith(shell(e.request, url));
});
