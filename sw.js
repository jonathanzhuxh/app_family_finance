'use strict';

importScripts('/shared/sw-core.js?v=1');

self.initShellServiceWorker({
  cacheName: 'family-finance-shell-v21',
  cachePrefix: 'family-finance-shell-',
  allowPrefixes: [new URL('./', self.location).pathname],
  shellUrls: [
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
  ],
});
