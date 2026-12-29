// Keeps Adventure Planner's own files on the device so the app opens without
// a connection. Trip and checklist data is stored by the app itself
// (IndexedDB); this worker never touches Supabase or /api requests.
//
// - Pages: network first (so a new deploy shows right away), falling back to
//   the saved copy when offline or the network is too slow.
// - Built files (assets/*, hashed names), icons: saved on first use.
// - Google Fonts: saved copy first, refreshed in the background.

// v2: v1 could store an HTML page in place of a missing script (blank screen).
const CACHE = 'adventure-planner-app-v2';
const NAVIGATION_TIMEOUT_MS = 8000;
const PREVIOUS_INDEX_URL = new URL('./__previous-index.html', self.registration.scope).href;
const scopeUrl = new URL(self.registration.scope);
const INDEX_URL = new URL('./', scopeUrl).href;

// Asset URLs referenced by an index.html.
const assetUrls = html =>
  [...html.matchAll(/(?:src|href)="([^"]+)"/g)]
    .map(match => new URL(match[1], scopeUrl).href)
    .filter(url => url.startsWith(scopeUrl.origin) && /\/assets\//.test(url));

// A real script or stylesheet, not the app page that the host sends back
// for a file that no longer exists.
const isAssetResponse = response =>
  response.ok && !(response.headers.get('content-type') || '').includes('text/html');

async function cacheIndexAndAssets(response) {
  const cache = await caches.open(CACHE);
  const html = await response.clone().text();
  const urls = assetUrls(html);
  // Save the new build's files before switching the saved page to it, so the
  // saved page never points at files that aren't saved.
  const saved = await Promise.all(urls.map(async url => {
    const cached = await cache.match(url);
    if (cached && isAssetResponse(cached)) return true;
    try {
      const assetResponse = await fetch(url, { cache: 'no-store' });
      if (!isAssetResponse(assetResponse)) return false;
      await cache.put(url, assetResponse);
      return true;
    } catch {
      return false;
    }
  }));
  if (saved.includes(false)) return; // Try again on the next visit.
  const previous = await cache.match(INDEX_URL);
  const previousHtml = previous ? await previous.text() : '';
  if (previousHtml && previousHtml !== html) {
    await cache.put(PREVIOUS_INDEX_URL, new Response(previousHtml, { headers: { 'content-type': 'text/html' } }));
  }
  await cache.put(INDEX_URL, response.clone());
  // Keep the files of this build and the one before it (a page that is still
  // open may need them); drop older ones.
  const keep = new Set([...urls, ...assetUrls(previousHtml === html ? '' : previousHtml)]);
  for (const request of await cache.keys()) {
    if (/\/assets\/.+\.(js|css)$/.test(request.url) && !keep.has(request.url)) await cache.delete(request);
  }
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    try {
      const response = await fetch(INDEX_URL, { cache: 'no-store' });
      if (response.ok) await cacheIndexAndAssets(response);
    } catch {
      // Offline during install: saved on the next visit.
    }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith('adventure-planner-app-') && key !== CACHE) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

async function handleNavigation(event) {
  const network = fetch(event.request);
  // Save the fresh page (and its files) even if the saved copy was shown first.
  event.waitUntil(network.then(response => {
    if (response.ok && (response.headers.get('content-type') || '').includes('text/html')) {
      return cacheIndexAndAssets(response.clone());
    }
  }).catch(() => undefined));
  const timeout = new Promise(resolve => setTimeout(() => resolve(null), NAVIGATION_TIMEOUT_MS));
  try {
    const response = await Promise.race([network, timeout]);
    if (response) return response;
  } catch {
    // Offline: use the saved copy below.
  }
  const cached = await caches.match(INDEX_URL);
  if (cached) return cached;
  return network; // Nothing saved yet: wait for the network after all.
}

async function cacheFirst(request) {
  const cached = await caches.match(request);
  if (cached && isAssetResponse(cached)) return cached;
  const response = await fetch(request);
  if (isAssetResponse(response)) {
    const cache = await caches.open(CACHE);
    await cache.put(request, response.clone());
  }
  return response;
}

async function staleWhileRevalidate(event) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(event.request);
  const network = fetch(event.request).then(response => {
    if (response.ok || response.type === 'opaque') cache.put(event.request, response.clone());
    return response;
  });
  if (cached) {
    event.waitUntil(network.catch(() => undefined));
    return cached;
  }
  return network;
}

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);

  if (url.origin === scopeUrl.origin) {
    if (/\/(api|_vercel)\//.test(url.pathname)) return;
    if (request.mode === 'navigate') {
      event.respondWith(handleNavigation(event));
      return;
    }
    if (url.pathname.endsWith('/sw.js')) return;
    if (/\/assets\/|\.(svg|png|ico|webmanifest)$/.test(url.pathname)) {
      event.respondWith(cacheFirst(request));
    }
    return;
  }

  if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') {
    event.respondWith(staleWhileRevalidate(event));
  }
});
