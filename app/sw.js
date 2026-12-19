/* LearnNest Service Worker: network-first app shell with offline fallback for standalone PWA launch. */

const CACHE_NAME = "learnnest-shell-v4";
const SHELL_URLS = [
  "/",
  "/index.html",
  "/style.css",
  "/print.css",
  "/app.js",
  "/manifest.webmanifest",
  "/icon-192.png",
  "/icon-512.png",
  "/apple-touch-icon.png",
  "/fonts/jmh.ttf",
  "/fonts/jmh-bold.ttf",
  "/fonts/jmh-thin.ttf",
  "/fonts/jmh-black.ttf"
];

const BYPASS_PREFIXES = [
  "/api/",
  "/upload",
  "/process",
  "/job/",
  "/jobs",
  "/health",
  "/progress",
  "/build/",
  "/audio/",
  "/raw/"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_URLS)).catch(() => undefined)
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (BYPASS_PREFIXES.some((prefix) => url.pathname === prefix || url.pathname.startsWith(prefix))) {
    return;
  }

  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => undefined);
        }
        return res;
      })
      .catch(async () => {
        const cached = await caches.match(req);
        if (cached) return cached;
        if (req.mode === "navigate") {
          const fallback = await caches.match("/index.html");
          if (fallback) return fallback;
        }
        throw new Error("Offline and not cached");
      })
  );
});
