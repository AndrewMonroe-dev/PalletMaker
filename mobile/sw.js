/* Offline cache for the phone version, so it opens and builds AR with no signal in a store.
   Cache-first: every file below is stored on first visit and served from the phone after that.
   RELEASE RULE: bump VERSION whenever any file in mobile/ changes. The changed sw.js is what tells
   the phone to fetch the new files. Without a bump the phone keeps the old copy.
   The launch intro files below live in the DESKTOP folders (../vendor, ../js) and are shared with
   it, so a change to the desktop intro also needs a bump here to reach phones. */

const VERSION = 'pm-mobile-23';
const FILES = [
  './',
  'index.html',
  'style.css',
  'app.js',
  'layout.js',
  'ar.js',
  'thumb.js',
  'desktop.js',
  'recap.js',
  'manifest.webmanifest',
  'icon-180.png',
  'icon-512.png',
  '../vendor/lottie_light.min.js',
  '../js/introAnimation.js',
  '../js/splash.js',
  'vendor/three/build/three.module.js',
  'vendor/three/examples/jsm/exporters/USDZExporter.js',
  'vendor/three/examples/jsm/libs/fflate.module.js',
  'vendor/three/examples/jsm/utils/TextureUtils.js'
];

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const cache = await caches.open(VERSION);
    await cache.addAll(FILES.map(f => new Request(f, { cache: 'reload' })));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const key of await caches.keys()) if (key !== VERSION) await caches.delete(key);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  e.respondWith((async () => {
    const hit = await caches.match(e.request, { ignoreSearch: true });
    return hit || fetch(e.request);
  })());
});
