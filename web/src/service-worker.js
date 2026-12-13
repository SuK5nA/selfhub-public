const cachePrefix = 'selfhub-shell-';
const cacheName = cachePrefix + version;
const shellFiles = new Set(shellPaths);

self.addEventListener('install', (event) => {
  const requests = shellPaths.map((path) => new Request(path, {
    cache: 'reload', credentials: 'omit', redirect: 'error',
  }));
  event.waitUntil(caches.open(cacheName).then((cache) => cache.addAll(requests)));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith(cachePrefix) && key !== cacheName) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const { origin, pathname } = new URL(request.url);
  if (request.method !== 'GET' || origin !== self.location.origin) return;

  if (request.mode === 'navigate' && /^\/(?:notes(?:\/[^/]+(?:\/edit)?)?|login|devices|sync|tasks|ai|activity|connectors|workspaces|services|cards)?\/?$/.test(pathname)) {
    event.respondWith(fetch(request).catch(async () => {
      const cache = await caches.open(cacheName);
      return await cache.match('/index.html') ?? Response.error();
    }));
  } else if (shellFiles.has(pathname)) {
    event.respondWith((async () => {
      const cache = await caches.open(cacheName);
      return await cache.match(pathname) ?? fetch(request);
    })());
  }
});
