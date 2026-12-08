const manifestId = "workspace-harness-manifest";
const cachePrefix = "workspace-harness-shell-";

function manifestLink(): HTMLLinkElement {
  const existing = document.querySelector(`#${manifestId}`);
  if (existing instanceof HTMLLinkElement) return existing;
  existing?.remove();
  const link = document.createElement("link");
  link.id = manifestId;
  link.rel = "manifest";
  link.href = "/api/manifest.webmanifest";
  link.crossOrigin = "use-credentials";
  document.head.append(link);
  return link;
}

export async function enablePwa(): Promise<void> {
  manifestLink();
  if (!("serviceWorker" in navigator) || !window.isSecureContext) return;
  const registration = await navigator.serviceWorker.register("/sw.js", {
    scope: "/",
    updateViaCache: "none",
  });
  await registration.update();
}

export async function disablePwa(): Promise<void> {
  document.getElementById(manifestId)?.remove();
  if ("serviceWorker" in navigator) {
    const registrations = await navigator.serviceWorker.getRegistrations();
    await Promise.all(
      registrations
        .filter(({ scope }) => new URL(scope).origin === window.location.origin)
        .map((registration) => registration.unregister()),
    );
  }
  if ("caches" in window) {
    const names = await caches.keys();
    await Promise.all(
      names
        .filter((name) => name.startsWith(cachePrefix))
        .map((name) => caches.delete(name)),
    );
  }
}
