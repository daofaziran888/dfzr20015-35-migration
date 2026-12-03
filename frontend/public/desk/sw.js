const prefix = `field-notebook:${self.registration.scope}:`;
// 版本 2：携带草稿身份的离线队列引擎上线，缓存名随资源版本切换，
// activate 时会清理同前缀的旧缓存，保证重开拿到新版 main.js / queue-engine.js。
const cacheName = prefix + "queue-v2-draft-identity-20261203";
const assets = [
  "./index.html",
  "./desk.css",
  "./main.js",
  "./client.js",
  "./queue-engine.js",
  "./queue-panel.js",
  "./manifest.webmanifest",
  "./icon-192.png",
  "./icon-512.png",
];
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(cacheName)
      .then((cache) => cache.addAll(assets))
      .then(() => self.skipWaiting()),
  );
});
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith(prefix) && key !== cacheName)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});
const urls = new Set(
  assets.map((p) => new URL(p, self.registration.scope).href),
);
self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  url.search = "";
  if (url.href === self.registration.scope) url.pathname += "index.html";
  if (!urls.has(url.href)) return;
  event.respondWith(
    caches
      .open(cacheName)
      .then(
        async (cache) => (await cache.match(url.href)) || fetch(event.request),
      ),
  );
});
