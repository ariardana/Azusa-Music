/* Minimal service worker for Azusa Music.
   Purpose: satisfy the PWA install criteria (installable app) WITHOUT caching
   assets — a stale cache was the reason the old SW was removed. We take control
   immediately and always serve from the network, so updates are never stale. */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
/* Pure network pass-through (no offline cache), with one retry for page
   navigations so a momentary network hiccup (e.g. returning from the
   Spotify login redirect) does not land on Chrome's error page. */
self.addEventListener('fetch', (event) => {
  if (event.request.mode === 'navigate') {
    event.respondWith(
      fetch(event.request).catch(() =>
        new Promise((resolve) => setTimeout(resolve, 800)).then(() => fetch(event.request)),
      ),
    );
    return;
  }
  event.respondWith(fetch(event.request).catch(() => Response.error()));
});
