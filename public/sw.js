const CACHE_NAME = 'letax-static-v3';

const PRECACHE_URLS = [
  './',
  './index.html',
  './vendor/pdfjs/pdf.worker.min.mjs',
  './vendor/tesseract/worker.min.js',
  './vendor/tesseract-core/tesseract-core-simd-lstm.wasm.js',
  './vendor/tesseract-core/tesseract-core-simd-lstm.wasm',
  './vendor/zxing/zxing_reader.wasm',
  './vendor/tessdata/eng.traineddata.gz',
  './vendor/tessdata/fra.traineddata.gz',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => Promise.allSettled(PRECACHE_URLS.map((url) => cache.add(url))))
      .catch(() => undefined),
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      // Only purge older letax-static-* app caches — NEVER delete transformers-cache (cached ONNX AI weights)!
      const staleKeys = keys.filter((k) => k.startsWith('letax-static-') && k !== CACHE_NAME);
      await Promise.all(staleKeys.map((k) => caches.delete(k)));
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // Allow static GET downloads of ONNX model weights from HuggingFace (cached by Transformers.js),
  // while blocking all other external origins.
  if (url.origin !== self.location.origin) {
    const isHfModelHost =
      url.hostname === 'huggingface.co' ||
      url.hostname.endsWith('.hf.co') ||
      url.hostname.endsWith('.huggingface.co');
    if (isHfModelHost) {
      return;
    }
    event.respondWith(Response.error());
    return;
  }

  // Never cache unbundled Vite dev-server module transforms (`/@vite/`, `/src/`, `/node_modules/`),
  // which would otherwise mix stale pre-bundled Svelte runtime instances across HMR/dependency updates.
  if (
    url.pathname.startsWith('/@') ||
    url.pathname.startsWith('/src/') ||
    url.pathname.startsWith('/node_modules/')
  ) {
    return;
  }

  const isHtmlNavigation =
    req.mode === 'navigate' ||
    url.pathname.endsWith('/') ||
    url.pathname.endsWith('.html');

  if (isHtmlNavigation) {
    // Network-first for HTML entrypoints so online reloads always pick up new builds,
    // falling back seamlessly to precached index.html when offline.
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.status === 200 && res.type === 'basic') {
            const clone = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, clone)).catch(() => undefined);
          }
          return res;
        })
        .catch(() =>
          caches.match(req).then((hit) => hit || caches.match('./index.html') || Response.error()),
        ),
    );
    return;
  }

  // Cache-first with background refresh for hashed static bundles and vendor WASM/traineddata assets.
  event.respondWith(
    caches.match(req).then((cached) => {
      const fetchPromise = fetch(req)
        .then((res) => {
          if (res && res.status === 200 && res.type === 'basic') {
            const clone = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, clone)).catch(() => undefined);
          }
          return res;
        })
        .catch(() => cached || Response.error());
      return cached || fetchPromise;
    }),
  );
});
