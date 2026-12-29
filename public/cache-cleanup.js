// Retire only the former PWA runtime caches. Preserve IndexedDB and device keys.
self.addEventListener("activate", (event) => {
  event.waitUntil(Promise.all(["static-assets", "start-url", "pages"].map((name) => caches.delete(name))));
});
