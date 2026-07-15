/**
 * Offline cache for PQQ Kiosk PWA.
 * Does not clear localStorage on update.
 * Shell assets (HTML/CSS/JS): stale-while-revalidate so deploys refresh after CACHE_NAME bump.
 */
var CACHE_NAME = 'pqq-kiosk-v19';
var PRECACHE = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './manifest.json',
  './vendor/html5-qrcode.min.js',
  './assets/icons/logo-MP-remove-bg.png',
  './assets/icons/icon-192.png',
  './assets/icons/icon-512.png'
];

var SHELL_PATHS = {
  '/': true,
  '/index.html': true,
  '/styles.css': true,
  '/app.js': true
};

function isShellRequest(url) {
  var path = url.pathname.replace(/\/$/, '') || '/';
  // GitHub Pages may host under /DIEMDANH/ — match by filename.
  if (/\/(index\.html)?$/.test(url.pathname) || url.pathname.endsWith('/')) {
    return true;
  }
  if (path.endsWith('/styles.css') || path.endsWith('/app.js')) {
    return true;
  }
  return !!SHELL_PATHS[path];
}

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE_NAME).then(function (cache) {
      return cache.addAll(PRECACHE);
    }).then(function () {
      return self.skipWaiting();
    })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(
        keys
          .filter(function (key) {
            return key !== CACHE_NAME;
          })
          .map(function (key) {
            return caches.delete(key);
          })
      );
    }).then(function () {
      return self.clients.claim();
    })
  );
});

self.addEventListener('fetch', function (event) {
  var request = event.request;
  if (request.method !== 'GET') {
    return;
  }

  var url = new URL(request.url);
  // Never cache Apps Script API or opaque cross-origin POSTs via SW.
  if (url.origin !== self.location.origin) {
    return;
  }

  if (isShellRequest(url)) {
    event.respondWith(
      caches.open(CACHE_NAME).then(function (cache) {
        return cache.match(request).then(function (cached) {
          var networkPromise = fetch(request)
            .then(function (response) {
              if (response && response.status === 200 && response.type !== 'opaque') {
                cache.put(request, response.clone());
              }
              return response;
            })
            .catch(function () {
              return cached;
            });
          // Stale-while-revalidate: serve cache immediately, refresh in background.
          if (cached) {
            networkPromise.catch(function () {});
            return cached;
          }
          return networkPromise;
        });
      })
    );
    return;
  }

  event.respondWith(
    caches.match(request).then(function (cached) {
      if (cached) {
        return cached;
      }
      return fetch(request)
        .then(function (response) {
          if (!response || response.status !== 200 || response.type === 'opaque') {
            return response;
          }
          var clone = response.clone();
          caches.open(CACHE_NAME).then(function (cache) {
            cache.put(request, clone);
          });
          return response;
        })
        .catch(function () {
          if (request.mode === 'navigate') {
            return caches.match('./index.html');
          }
          return caches.match(request);
        });
    })
  );
});
