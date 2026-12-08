const cacheName = "workspace-harness-shell-v4";
const shellAssets = ["/", "/app-icon.svg"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    fetch("/", { cache: "no-store", credentials: "same-origin" })
      .then(async (response) => {
        if (!response.ok) throw new Error("App shell unavailable");
        const html = await response.clone().text();
        const assets = [
          ...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g),
        ].map((match) => match[1]);
        const cache = await caches.open(cacheName);
        await cache.addAll([...new Set([...shellAssets, ...assets])]);
      })
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) =>
        Promise.all(
          names
            .filter(
              (name) =>
                name.startsWith("workspace-harness-shell-") &&
                name !== cacheName,
            )
            .map((name) => caches.delete(name)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (
    request.method !== "GET" ||
    url.origin !== self.location.origin ||
    url.pathname.startsWith("/api/")
  )
    return;
  if (
    request.mode !== "navigate" &&
    !url.pathname.startsWith("/assets/") &&
    url.pathname !== "/app-icon.svg"
  )
    return;
  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response.ok)
          event.waitUntil(
            caches
              .open(cacheName)
              .then((cache) => cache.put(request, response.clone())),
          );
        return response;
      })
      .catch(async () => {
        const cache = await caches.open(cacheName);
        return (
          (await cache.match(request)) ??
          (request.mode === "navigate" ? cache.match("/") : undefined)
        );
      }),
  );
});
