// App shell only: map packages are explicitly saved and reopened by the user.
const CACHE = /*__ATLAS_SW_CACHE__*/ "atlas-shell-v35";
let generation = 0;
let paused = false;
const writes = new Set();

const BASE = new URL("./", self.location.href).pathname;
const scopePath = (p) => (p === "/" ? BASE : BASE + p.replace(/^\//, ""));

const SHELL_PATHS = /*__ATLAS_SW_SHELL__*/ [
  "/",
  "/tokens.css",
  "/client.css",
  "/atlas-meridian.svg",
  "/client-config.json",
  "/main.js",
  "/mesh-worker.js",
  "/offline-worker.js",
  "/acquisition-worker.js",
  "/routing-worker.js",
  "/plugin-worker.js",
  "/wasm/atlas_renderer_bg.wasm",
  "/wasm/atlas_routing_wasm_bg.wasm",
  "/wasm/atlas_spatial_wasm_bg.wasm",
];
const LAZY_PATHS = /*__ATLAS_SW_LAZY__*/ [
  "/compose.html",
  "/compose.js",
  "/chat-panel.js",
  "/spreadsheet-worker.js",
  "/chat-data-worker.js",
  "/chat-code-worker.js",
  "/wasm/quickjs.wasm",
];
const SHELL = SHELL_PATHS.map(scopePath);
const LAZY = LAZY_PATHS.map(scopePath);
const CONFIG_PATH = scopePath("/client-config.json");

self.addEventListener("message", (event) => {
  if (event.data === "restore-atlas-shell") {
    const epoch = generation;
    const restore = (async () => {
      if (paused) throw new Error("App cache is paused after purge");
      const cache = await caches.open(CACHE);
      await Promise.all(
        SHELL.map(async (path) => {
          if (await cache.match(path)) return;
          const response = await fetch(path, { cache: "no-cache" });
          if (!response.ok) throw new Error(`Could not cache ${path}`);
          if (paused || epoch !== generation)
            throw new Error("App cache was purged");
          await cache.put(path, response);
        }),
      );
    })();
    writes.add(restore);
    event.waitUntil(
      restore
        .then(
          () => event.ports[0]?.postMessage({ ok: true }),
          (error) => event.ports[0]?.postMessage({ error: String(error) }),
        )
        .finally(() => writes.delete(restore)),
    );
    return;
  }
  if (event.data !== "purge-atlas-caches") return;
  paused = true;
  generation++;
  event.waitUntil(
    (async () => {
      try {
        await Promise.allSettled([...writes]);
        await Promise.all(
          (await caches.keys())
            .filter((k) => k.startsWith("atlas-shell-"))
            .map((k) => caches.delete(k)),
        );
        event.ports[0]?.postMessage({ ok: true });
      } catch (error) {
        event.ports[0]?.postMessage({ error: String(error) });
      }
    })(),
  );
});

self.addEventListener("install", (event) =>
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting()),
  ),
);

self.addEventListener("activate", (event) =>
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith("atlas-shell-") && k !== CACHE)
            .map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  ),
);

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  const relPath = url.pathname.startsWith(BASE)
    ? "/" + url.pathname.slice(BASE.length)
    : null;
  if (
    event.request.method !== "GET" ||
    url.origin !== location.origin ||
    relPath === null ||
    !(
      SHELL.includes(url.pathname) ||
      LAZY.includes(url.pathname) ||
      /^\/(?:plugins\/[a-f0-9]{64}|chunk-[a-zA-Z0-9_-]+)\.js$/.test(relPath)
    )
  )
    return;
  if (event.request.mode === "navigate") paused = false;
  const cacheKey = url.pathname;
  const epoch = generation;
  const refresh = async () => {
    const response = await fetch(event.request);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    if (!paused && epoch === generation) {
      const copy = response.clone();
      const write = (async () => {
        const cache = await caches.open(CACHE);
        if (!paused && epoch === generation) await cache.put(cacheKey, copy);
      })();
      writes.add(write);
      void write.finally(() => writes.delete(write));
    }
    return response;
  };
  // Keep runtime config & navigations fresh; serve static shell assets stale-while-revalidate.
  if (cacheKey === CONFIG_PATH || event.request.mode === "navigate") {
    event.respondWith(
      refresh().catch(async () => {
        const cached = await caches.match(cacheKey);
        return cached || Response.error();
      }),
    );
    return;
  }
  event.respondWith(
    (async () => {
      const cached = await caches.match(cacheKey);
      const network = refresh();
      if (cached) {
        event.waitUntil(network.catch(() => {}));
        return cached;
      }
      try {
        return await network;
      } catch {
        return Response.error();
      }
    })(),
  );
});
