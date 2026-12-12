import type { PushSubscriptionInput } from "../../core/contracts/push.ts";
import type { PushDevice } from "../../core/models/push-notifications.ts";
import type { SignOutClearable } from "../../core/models/session.ts";

// The browser side of new-mail notifications (ADR 0223): the service worker in
// public/sw.js and this browser's push subscription. Nothing here runs until a
// person opens the Settings menu, so no worker is registered for anyone else.

const WORKER = "/sw.js";
const SCOPE = "/";

function encode(buffer: ArrayBuffer | null) {
  if (!buffer) return "";
  let text = "";
  for (const byte of new Uint8Array(buffer)) text += String.fromCharCode(byte);
  return btoa(text).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decode(value: string) {
  const text = atob(value.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(text, (char) => char.charCodeAt(0));
}

/** iPhone and iPad offer Web Push only to an app added to the Home Screen.
 * iPadOS reports itself as a Mac, so touch support tells them apart. */
function iosBrowserTab() {
  const apple =
    /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  const installed =
    window.matchMedia("(display-mode: standalone)").matches ||
    (navigator as { standalone?: boolean }).standalone === true;
  return apple && !installed;
}

function registration() {
  return navigator.serviceWorker.getRegistration(SCOPE);
}

function describe(subscription: PushSubscription): PushSubscriptionInput {
  return {
    endpoint: subscription.endpoint,
    p256dh: encode(subscription.getKey("p256dh")),
    auth: encode(subscription.getKey("auth")),
  };
}

/** A subscription made with another key cannot be signed for by this server.
 * A browser that does not report the key is taken at its word. */
function madeWith(subscription: PushSubscription, publicKey: string) {
  const key = (subscription.options as PushSubscriptionOptions | undefined)?.applicationServerKey;
  return !key || encode(key) === publicKey;
}

async function unsubscribe() {
  if (!("serviceWorker" in navigator)) return;
  const worker = await registration();
  if (!worker) return;
  const subscription = await worker.pushManager?.getSubscription();
  await subscription?.unsubscribe();
  // Nothing stays installed while notifications are off.
  await worker.unregister();
}

export const pushDevice: PushDevice & SignOutClearable = {
  support() {
    if (iosBrowserTab()) return "needs-install";
    return window.isSecureContext &&
      "serviceWorker" in navigator &&
      "PushManager" in window &&
      "Notification" in window
      ? "supported"
      : "unsupported";
  },
  permission() {
    return "Notification" in window ? Notification.permission : "denied";
  },
  async current(publicKey) {
    const subscription = await (await registration())?.pushManager.getSubscription();
    return subscription && madeWith(subscription, publicKey) ? describe(subscription) : null;
  },
  async subscribe(publicKey) {
    // First, while the click still counts as the person's action.
    if ((await Notification.requestPermission()) !== "granted") return null;
    // Never served from the HTTP cache, also for scripts it would import.
    await navigator.serviceWorker.register(WORKER, { scope: SCOPE, updateViaCache: "none" });
    const worker = await navigator.serviceWorker.ready;
    let subscription = await worker.pushManager.getSubscription();
    if (subscription && !madeWith(subscription, publicKey)) {
      await subscription.unsubscribe();
      subscription = null;
    }
    subscription ??= await worker.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: decode(publicKey),
    });
    return describe(subscription);
  },
  unsubscribe,
  /** Sign-out and account deletion: this browser stops listening. The server
   * drops its record when the push service next reports the subscription gone. */
  clear() {
    void unsubscribe().catch(() => {});
  },
};

/** Calls `open` with the app link of a clicked notification (public/sw.js). */
export function onNotificationOpen(open: (path: string) => void) {
  if (!("serviceWorker" in navigator)) return () => {};
  const listener = (event: MessageEvent) => {
    const data = event.data as { type?: unknown; url?: unknown } | null;
    if (data?.type === "senlo:open" && typeof data.url === "string" && data.url.startsWith("/app"))
      open(data.url);
  };
  navigator.serviceWorker.addEventListener("message", listener);
  return () => navigator.serviceWorker.removeEventListener("message", listener);
}
