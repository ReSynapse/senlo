import { batch, computed, createModel, signal } from "@preact/signals-core";
import { ApiError, errorMessage, type ApiClient } from "../api/client.ts";
import {
  deletePushSubscription,
  findPushSubscription,
  getPushStatus,
  putPushSubscription,
  type PushSubscriptionInput,
  type PushSubscriptionRecord,
} from "../contracts/push.ts";

/** `needs-install`: an iPhone or iPad browser tab, where notifications only
 * work once the app is added to the Home Screen. */
export type PushSupport = "supported" | "unsupported" | "needs-install";
export type PushPermission = "default" | "granted" | "denied";

/** The platform's notification APIs. The web implements it with the browser's
 * service worker and push manager (`src/web/lib/push-device.ts`). */
export interface PushDevice {
  support(): PushSupport;
  permission(): PushPermission;
  /** This browser's subscription made with `publicKey`, if it has one. */
  current(publicKey: string): Promise<PushSubscriptionInput | null>;
  /** Asks for permission and subscribes. Call it from the person's own action.
   * Null when they do not allow notifications. */
  subscribe(publicKey: string): Promise<PushSubscriptionInput | null>;
  unsubscribe(): Promise<void>;
}

/** `hidden`: nothing to show, either not loaded yet or not offered here. */
export type PushState = "hidden" | "unsupported" | "needs-install" | "denied" | "on" | "off";

/**
 * New-mail notifications for this browser or installed app (ADR 0223). "On"
 * means the server holds this browser's subscription for the signed-in account,
 * so another account on the same browser reads "off".
 */
export const PushNotificationsModel = createModel((api: ApiClient, device: PushDevice) => {
  const loaded = signal(false);
  const available = signal(false);
  const support = signal<PushSupport>("unsupported");
  const permission = signal<PushPermission>("default");
  const subscription = signal<PushSubscriptionRecord | null>(null);
  const busy = signal(false);
  const error = signal<string | null>(null);
  let publicKey: string | null = null;
  let generation = 0;

  const state = computed<PushState>(() => {
    if (!loaded.value || !available.value) return "hidden";
    if (support.value !== "supported") return support.value;
    if (subscription.value) return "on";
    return permission.value === "denied" ? "denied" : "off";
  });

  /** Reads whether notifications are offered and whether this browser is on.
   * Safe to repeat; a later call replaces an earlier one still in flight. */
  async function load() {
    const version = ++generation;
    error.value = null;
    try {
      const status = await api.call(getPushStatus);
      if (version !== generation) return;
      const supported = device.support(),
        allowed = device.permission();
      let found: PushSubscriptionRecord | null = null;
      if (status.available && status.publicKey && supported === "supported") {
        const current = allowed === "granted" ? await device.current(status.publicKey) : null;
        if (current)
          found = (await api.call(findPushSubscription, { body: { endpoint: current.endpoint } }))
            .subscription;
      }
      if (version !== generation) return;
      batch(() => {
        publicKey = status.publicKey;
        available.value = status.available && status.publicKey !== null;
        support.value = supported;
        permission.value = allowed;
        subscription.value = found;
        loaded.value = true;
      });
    } catch (caught) {
      if (version === generation) error.value = errorMessage(caught);
    }
  }

  async function turnOn() {
    if (busy.peek() || !publicKey || state.peek() !== "off") return false;
    const version = generation;
    busy.value = true;
    error.value = null;
    try {
      const subscribed = await device.subscribe(publicKey);
      permission.value = device.permission();
      // Not allowed: the state now reads "denied", or stays "off" if dismissed.
      if (!subscribed) return false;
      try {
        const saved = await api.call(putPushSubscription, { body: subscribed });
        if (version === generation) subscription.value = saved.subscription;
        return true;
      } catch (caught) {
        // The server did not keep it, so the browser should not either.
        await device.unsubscribe().catch(() => {});
        throw caught;
      }
    } catch (caught) {
      error.value =
        caught instanceof ApiError
          ? errorMessage(caught)
          : "Could not turn on notifications in this browser.";
      return false;
    } finally {
      busy.value = false;
    }
  }

  async function turnOff() {
    const current = subscription.peek();
    if (busy.peek() || !current) return false;
    busy.value = true;
    error.value = null;
    try {
      // The server stops first, so a browser that fails to unsubscribe hears nothing more.
      await api.call(deletePushSubscription, { params: { id: current.id } }).catch((caught) => {
        // Already gone, for example removed after the push service dropped it.
        if (!(caught instanceof ApiError && caught.status === 404)) throw caught;
      });
      subscription.value = null;
      await device.unsubscribe().catch(() => {});
      return true;
    } catch (caught) {
      error.value = errorMessage(caught);
      return false;
    } finally {
      busy.value = false;
    }
  }

  /** Forgets what was read, for example when another account signs in. */
  function reset() {
    generation++;
    batch(() => {
      loaded.value = false;
      subscription.value = null;
      error.value = null;
    });
  }

  return { state, busy, error, load, turnOn, turnOff, reset };
});
export type PushNotificationsModel = InstanceType<typeof PushNotificationsModel>;
