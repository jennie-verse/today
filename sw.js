// Keep VERSION in step with APP_BUILD in ./src/version.js.
const VERSION = "2026.12.23-audit1";
const CACHE_NAME = `today-${VERSION}`;

const APP_SHELL = [
  "./",
  "./index.html",
  "./manifest.webmanifest",
  "./assets/app.css",
  "./assets/fonts/lexend-400.woff2",
  "./assets/fonts/lexend-700.woff2",
  "./src/app.js",
  "./src/timeline-time.js",
  "./src/timeline-model.js",
  "./src/timeline-store.js",
  "./src/timeline-ui.js",
  "./src/timeline-sync.js",
  "./src/timeline-markdown.js",
  "./src/data-transfer.js",
  "./src/intake.js",
  "./src/version.js",
  "./src/model.js",
  "./src/nlp-date.js",
  "./src/store.js",
  "./src/sync.js",
  "./src/sync-runner.js",
  "./src/journal.js",
  "./src/journal-record.js",
  "./src/backup.js",
  "./src/settings.js",
  "./src/ui.js",
  "./icons/icon-180.png",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
];

// Shared modules live in another repository but on the same origin, so they
// can be cached. Added one by one rather than with addAll: a single failure
// there must not stop the whole app from installing.
const OPTIONAL_ASSETS = [
  "../shared/v2/sync.js",
  "../shared/v2/journal.js",
];

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    // cache: 'reload' bypasses the browser's own HTTP cache — without it, a
    // recently-visited asset can still be HTTP-cache-fresh and get copied
    // straight into the new versioned CACHE_NAME unchanged, silently
    // defeating the whole point of bumping VERSION on a real edit.
    await Promise.all(APP_SHELL.map(async (path) => {
      const response = await fetch(new URL(path, self.registration.scope), { cache: "reload" });
      if (!response.ok) throw new Error(`Missing app asset: ${path}`);
      await cache.put(path, response);
    }));
    await Promise.all(OPTIONAL_ASSETS.map(async (path) => {
      try {
        const response = await fetch(new URL(path, self.registration.scope), { cache: "reload" });
        if (response.ok) await cache.put(path, response);
      } catch { /* the fetch handler caches it on a later run */ }
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(
      keys.filter((key) => key.startsWith("today-") && key !== CACHE_NAME).map((key) => caches.delete(key))
    )).then(() => self.clients.claim())
  );
});

self.addEventListener("message", (event) => {
  if (event.data?.type === "SKIP_WAITING") self.skipWaiting();
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  // Cross-origin requests (Journal talks to https://api.github.com) are left
  // entirely alone — see loom's sw.js for why answering those from cache is
  // dangerous (reads would fail while writes still went through).
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Opening the app (with or without ?add=…) always resolves to the installed
  // index.html, so a long link never depends on the server and the text in the
  // address is never stored. Any other page goes to the network untouched.
  const isPage = request.mode === "navigate";
  const scopePath = new URL(self.registration.scope).pathname;
  const isShell = isPage && (url.pathname === scopePath || url.pathname === `${scopePath}index.html`);
  if (isPage && !isShell) return;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(isShell ? "./index.html" : request);
    if (cached) return cached;
    try {
      const response = await fetch(request);
      if (!isPage && !url.search && response.ok && response.type === "basic") {
        event.waitUntil(cache.put(request, response.clone()).catch(() => {}));
      }
      return response;
    } catch {
      return Response.error();
    }
  })());
});
