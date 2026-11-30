/* web/sw.js — F3-2: минимальный service worker PWA (app shell).
 * АDR-011: офлайн-сценарии не требуются — SW только для installability
 * и кэша app shell: /assets/* (content-hash, immutable) — cache-first,
 * навигация/статика — network-first с fallback на кэш. /v1/* (API) — мимо кэша.
 */
const CACHE = "study-assist-v1";

self.addEventListener("install", (e) => {
  e.waitUntil(
    caches
      .open(CACHE)
      .then((c) => c.add("/"))
      .catch(() => {}),
  );
  self.skipWaiting();
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))),
  );
  self.clients.claim();
});

function cachePut(req, res) {
  caches.open(CACHE).then((c) => c.put(req, res)).catch(() => {});
}

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.pathname.startsWith("/v1/")) return; // API/WS — только сеть

  if (url.pathname.startsWith("/assets/")) {
    // имена с content-hash — immutable: cache-first
    e.respondWith(
      caches.match(req).then(
        (hit) =>
          hit ??
          fetch(req).then((res) => {
            const copy = res.clone();
            cachePut(req, copy);
            return res;
          }),
      ),
    );
    return;
  }

  // навигация и прочие статики: network-first, fallback — кэш (app shell)
  e.respondWith(
    fetch(req)
      .then((res) => {
        const copy = res.clone();
        cachePut(req, copy);
        return res;
      })
      .catch(() => caches.match(req).then((hit) => hit ?? caches.match("/"))),
  );
});
