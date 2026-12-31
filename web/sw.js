// Keeps the app shell available when the background server is not running.
// Papers, cards and answers are never cached here: the server's library holds them.
const SHELL = 'easyreader-shell';
const VENDOR = 'easyreader-vendor';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(Promise.all([
  self.clients.claim(),
  caches.keys().then(names => Promise.all(names
    .filter(name => name !== SHELL && name !== VENDOR).map(name => caches.delete(name)))),
])));

self.addEventListener('fetch', event => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin ||
    url.pathname.startsWith('/api/') || url.pathname.startsWith('/auth/')) return;
  event.respondWith(url.pathname.startsWith('/vendor/') ? fromVendor(event) : fromShell(event));
});

/** Vendored files live under a versioned path, so a cached copy is always right. */
async function fromVendor(event) {
  const cache = await caches.open(VENDOR);
  const cached = await cache.match(event.request);
  if (cached) return cached;
  const response = await fetch(event.request);
  if (response.ok) event.waitUntil(cache.put(event.request, response.clone()));
  return response;
}

async function fromShell(event) {
  const { request } = event;
  const cache = await caches.open(SHELL);
  // Every page URL (`/?paper=…`) is the same document; other files opened as a page are not.
  const isPage = request.mode === 'navigate' && new URL(request.url).pathname === '/';
  const key = isPage ? '/' : request;
  try {
    const response = await fetch(request);
    if (response.ok) event.waitUntil(cache.put(key, response.clone()));
    return response;
  } catch (error) {
    const cached = await cache.match(key);
    if (cached) return cached;
    throw error;
  }
}
