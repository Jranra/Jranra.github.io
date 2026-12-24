// Built from one Expo export by scripts/precache-web.cjs. No business data here.
const VERSION = 'eb54455e92d6d829c404';
const MANIFEST_HASH = '9w/tGKyGnSkMrsx2IEvmYIFnIxjGVNjSWXtl3ZdEK+E=';
const PREFIX = 'dietagent-shell-';
const SHELL = /^dietagent-shell-(?:[a-f0-9]{16}|[a-f0-9]{20})$/;
const META = 'dietagent-pwa-meta-v1';
const STATE = '/__dietagent/selected';
const manifestURL = version => '/precache-' + version + '.json';
const immutable = /[.-][a-f\d]{16,64}(?:@\d+x)?\.[a-z\d]+$/i;

async function verify(response, expected, path) {
  if (response?.status !== 200 || response.redirected) throw Error('Unavailable: ' + path);
  const bytes = await response.clone().arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  if (btoa(String.fromCharCode(...new Uint8Array(digest))) !== expected) throw Error('Mixed build: ' + path);
  const type = response.headers.get('content-type') || '';
  if ((path.endsWith('.js') && !/javascript/.test(type)) ||
      (path.endsWith('.wasm') && !type.includes('application/wasm')) ||
      (path.endsWith('.css') && !type.includes('text/css')) ||
      ((path === '/' || path.endsWith('.html')) && !type.includes('text/html'))) {
    throw Error('Incorrect media type: ' + path);
  }
  return response;
}

async function download(path, expected, timeout = 240000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    // A cold start may already have fetched the large entry. Still verify every byte.
    const request = cache => fetch(path, { cache, signal: controller.signal, redirect: 'error' });
    if (immutable.test(path)) {
      const response = await request('default');
      try { return await verify(response, expected, path); }
      catch {
        // A transient CDN miss or stale HTTP cache entry must not poison retries.
        return await verify(await request('reload'), expected, path);
      }
    }
    return await verify(await request('no-store'), expected, path);
  } finally {
    clearTimeout(timer);
  }
}

// The manifest itself is pinned to this worker. Never trust a partial list,
// even when every file that survived truncation happens to be available.
async function prepare(cache, installing, repair = false) {
  async function load(path, hash) {
    if (!installing) {
      try { return await verify(await cache.match(path), hash, path); }
      catch (error) { if (!repair) throw error; }
    }
    const result = await download(path, hash);
    await cache.put(path, result.clone());
    return result;
  }
  const manifest = await (await load(manifestURL(VERSION), MANIFEST_HASH)).json();
  const { files, entry } = manifest;
  if (manifest.version !== VERSION || !files['/'] || !files[entry] || !files['/manifest.webmanifest'] ||
      !Object.keys(files).some(p => p.endsWith('.wasm'))) throw Error('Incomplete manifest');
  // Many Expo route documents are identical. Verify the root independently,
  // then reuse its bytes only for routes with exactly the same pinned digest.
  const root = installing ? await load('/', files['/']) : null;
  const queue = Object.entries(files);
  // Limit concurrent downloads on mobile. Let in-flight puts finish before cleanup.
  let failure;
  async function run() {
    while (!failure && queue.length) {
      const [path, hash] = queue.pop();
      try {
        const sameRoot = root && hash === files['/'] && (path === '/' || path.endsWith('.html'));
        const result = sameRoot ? root.clone() : await load(path, hash);
        if (sameRoot && path !== '/') await cache.put(path, result.clone());
        if (path === '/' || path.endsWith('.html')) {
          const html = await result.text();
          if (!html.includes('name="dietagent-build" content="' + VERSION + '"') ||
              !html.includes('src="' + entry + '" integrity="sha256-' + files[entry] + '"')) {
            throw Error('Wrong entry: ' + path);
          }
        }
      } catch (error) { failure = error; }
    }
  }
  await Promise.all(Array.from({ length: 6 }, run));
  if (failure) throw failure;
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const name = PREFIX + VERSION;
    const existing = await caches.has(name);
    try {
      await prepare(await caches.open(name), true);
    } catch (error) {
      // A re-published version may also be the last working release.
      if (!existing) await caches.delete(name);
      console.warn('DietAgent installation failed', error);
      throw error;
    }
  })());
});

async function state() {
  const response = await caches.match(STATE, { cacheName: META });
  return response ? response.json() : { selected: VERSION };
}
async function save(value) {
  const cache = await caches.open(META);
  await cache.put(STATE, new Response(JSON.stringify(value)));
}

self.addEventListener('activate', event => {
  // Browsers also activate automatically once all old clients close.
  // Only an explicit USE message may change an existing selection.
  event.waitUntil((async () => {
    const saved = await caches.match(STATE, { cacheName: META });
    if (!saved) {
      const legacy = (await caches.keys()).find(name => SHELL.test(name) && name.length === PREFIX.length + 16);
      await save({ selected: VERSION, good: legacy?.slice(PREFIX.length) });
    } else {
      // A restored 16-digit legacy shell cannot display the new prompt.
      // Give it the same cold-start migration on the next fixed release.
      const { selected, failed } = await saved.json();
      if (selected.length === 16 && failed !== VERSION) await save({ selected: VERSION, good: selected });
    }
    await self.clients.claim();
  })());
});

async function prune(current, clientId) {
  const names = await caches.keys();
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  if (windows.some(win => win.id !== clientId) || self.registration.waiting || self.registration.installing) return;
  const keep = [VERSION, current.selected, current.good, current.previous].map(v => PREFIX + v);
  for (const name of names) {
    if (SHELL.test(name) && !keep.includes(name)) await caches.delete(name);
  }
}

async function handle(message, clientId) {
  const current = await state();
  const { selected, good, previous } = current;
  if (message.type === 'STATUS') return {
    version: VERSION, selected, fallback: good !== selected ? good : previous, failed: current.failed,
  };
  if (message.type === 'ACTIVATE' && message.version === VERSION) {
    await prepare(await caches.open(PREFIX + VERSION), false, true);
    await self.skipWaiting();
    return {};
  }
  if (message.type === 'USE' && message.version === VERSION) {
    await prepare(await caches.open(PREFIX + VERSION), false, true);
    await save({ ...current, selected: VERSION, failed: undefined });
    return {};
  }
  if (message.type === 'RECOVER' && message.version === selected) {
    const fallback = good !== selected ? good : previous;
    if (!fallback || !await caches.match('/', { cacheName: PREFIX + fallback })) throw Error('No fallback');
    await save({ selected: fallback, good: fallback, failed: selected });
    return {};
  }
  if (message.type === 'BOOT' && message.version === selected) {
    if (selected !== good) {
      current.previous = good;
      current.good = selected;
      await save(current);
    }
    await prune(current, clientId);
  }
  return {};
}

let messages = Promise.resolve();
self.addEventListener('message', event => {
  const port = event.ports[0];
  if (!port || !event.source?.id) return;
  messages = messages.then(() => handle(event.data, event.source.id))
    .then(value => port.postMessage(value), error => port.postMessage({ error: String(error) }));
  event.waitUntil(messages);
});

async function serve(path, navigation, request) {
  const { selected, good, previous } = await state();
  const cache = await caches.open(PREFIX + selected);
  const list = await cache.match(manifestURL(selected));
  const files = list ? (await list.json()).files : {};
  if (navigation) {
    // Expo routes share the application entry. Never persist URL parameters.
    const route = path.endsWith('.html') ? path : path + '.html';
    const key = files[route] ? route : '/';
    if (files[key]) {
      try {
        const fresh = await download(key, files[key], 4500);
        await cache.put(key, fresh.clone()).catch(() => {});
        return fresh;
      } catch { /* Offline, stale CDN or a different release awaiting approval. */ }
    }
    const local = (await cache.match(key)) || (await cache.match('/'));
    if (local) return local;
    const fallback = good !== selected ? good : previous;
    const last = fallback && await caches.match('/', { cacheName: PREFIX + fallback });
    if (last) return last;
    // Storage eviction can leave the registration intact. Restore only an
    // authenticated, complete export when the network is available again.
    try {
      const restored = await caches.open(PREFIX + VERSION);
      await prepare(restored, false, true);
      await save({ selected: VERSION });
      return await restored.match('/');
    } catch {
      return new Response('暂时无法启动，请联网后重试。', { status: 503, headers: { 'Content-Type': 'text/plain;charset=utf-8' } });
    }
  }
  if (immutable.test(path)) {
    const hit = await cache.match(path);
    if (hit) return hit;
    // Tabs still executing an older entry can lazily load their own assets.
    for (const name of await caches.keys()) {
      if (!SHELL.test(name) || name === PREFIX + selected) continue;
      const older = await caches.match(path, { cacheName: name });
      if (older) return older;
    }
  }
  if (files[path]) {
    try {
      const fresh = await download(path, files[path], 4500);
      await cache.put(path, fresh.clone()).catch(() => {});
      return fresh;
    } catch (error) {
      const cached = await cache.match(path);
      if (cached) return cached;
      throw error;
    }
  }
  return (await cache.match(path)) || fetch(request);
}

self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || request.method !== 'GET' || request.headers.has('range')) return;
  const navigation = request.mode === 'navigate' || (url.pathname === '/' && !url.search);
  if (!navigation && (url.search || !/^\/(?:assets\/|_expo\/|icons\/|manifest\.webmanifest$|favicon\.ico$)/.test(url.pathname))) return;
  event.respondWith(serve(url.pathname, navigation, request));
});
