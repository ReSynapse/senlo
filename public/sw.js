// senlo's service worker: new-mail notifications only (ADR 0223).
//
// It handles `push` and `notificationclick` and nothing else. There is no
// `fetch` handler and no cache, so the app is never served by this worker and
// can never be stale because of it. It is registered when a person turns
// notifications on and unregistered when they turn them off.

const APP = "/app";

/** Only same-origin app links are followed; anything else opens the mailbox. */
function appPath(value) {
  if (typeof value !== "string" || !value.startsWith(APP)) return APP;
  try {
    const url = new URL(value, self.location.origin);
    return url.origin === self.location.origin ? url.pathname + url.search : APP;
  } catch {
    return APP;
  }
}

// A new version takes over at once; there is no cached state to migrate.
self.addEventListener("install", () => self.skipWaiting());

self.addEventListener("push", (event) => {
  let data = null;
  try {
    data = event.data ? event.data.json() : null;
  } catch {
    // An unreadable payload still shows a notification: browsers require one per push.
  }
  const text = (value) => (typeof value === "string" ? value : "");
  event.waitUntil(
    self.registration.showNotification(text(data?.title) || "New mail", {
      body: text(data?.body),
      // The message id: a repeated push replaces its notification.
      tag: text(data?.tag) || undefined,
      icon: "/icon-192.png",
      data: { url: appPath(data?.url) },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const path = appPath(event.notification.data?.url);
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const open =
        windows.find((client) => client.focused) ??
        windows.find((client) => client.visibilityState === "visible") ??
        windows[0];
      if (!open) {
        await self.clients.openWindow(path);
        return;
      }
      // The open app routes to the message itself, keeping what is on screen.
      open.postMessage({ type: "senlo:open", url: path });
      await open.focus().catch(() => {});
    })(),
  );
});
