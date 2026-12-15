'use strict';

const CACHE_NAME = 'family-finance-shell-v20';
const CACHE_PREFIX = 'family-finance-shell-';
const SHELL_URLS = [
  './',
  './manifest.webmanifest?v=1',
  './assets/favicon.ico?v=1',
  './assets/favicon.svg?v=1',
  './assets/favicon-32.png?v=1',
  './assets/favicon-16.png?v=1',
  './assets/icon-180.png?v=1',
  './assets/icon-192.png?v=1',
  './assets/icon-512.png?v=1',
  './site/app.css?v=10',
  './site/app.js?v=17',
  './site/finance-model.js?v=3',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_URLS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME).map((k) => caches.delete(k)),
      ))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // Security redline: never cache /private/, /family/, encrypted blobs, or key files.
  if (
    url.pathname.startsWith('/private/')
    || url.pathname.startsWith('/family/')
    || /(\.enc|-key)\.json$/i.test(url.pathname)
  ) {
    return;
  }

  if (url.searchParams.has('v') && /\.(js|css|svg|png|ico|webmanifest)$/i.test(url.pathname)) {
    event.respondWith(
      caches.match(request).then((hit) => hit || fetch(request).then((response) => {
        if (response && response.ok && response.type === 'basic') {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)).catch(() => {});
        }
        return response;
      })),
    );
    return;
  }

  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response && response.ok && response.type === 'basic') {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)).catch(() => {});
        }
        return response;
      })
      .catch(() => caches.match(request).then((hit) => hit || caches.match('./'))),
  );
});
