import { createModel, signal } from "@preact/signals-core";
import { errorMessage, type ApiClient } from "../api/client.ts";
import {
  getBilling,
  type PAID_PLANS,
  openBillingPortal,
  startCheckout,
  syncBilling,
  type Billing,
} from "../contracts/billing.ts";
import type { LoadStatus } from "./load-status.ts";

/**
 * The active organization's plan. Checkout and the portal are
 * hosted by Polar, so those actions return a URL for the platform to open
 * (web: location.assign; Expo: WebBrowser.openBrowserAsync).
 */
export const BillingModel = createModel((api: ApiClient) => {
  const billing = signal<Billing | null>(null);
  const status = signal<LoadStatus>("idle");
  const error = signal<string | null>(null);
  const busy = signal(false);

  async function fetchState(sync: boolean) {
    status.value = "loading";
    try {
      billing.value = sync ? await api.call(syncBilling) : await api.call(getBilling);
      status.value = "ready";
      error.value = null;
    } catch (caught) {
      error.value = errorMessage(caught);
      status.value = "error";
    }
  }

  async function redirect(task: () => Promise<{ url: string }>): Promise<string | null> {
    busy.value = true;
    error.value = null;
    try {
      return (await task()).url;
    } catch (caught) {
      error.value = errorMessage(caught);
      return null;
    } finally {
      busy.value = false;
    }
  }

  return {
    billing,
    status,
    error,
    busy,
    load: () => fetchState(false),
    /** After returning from checkout: ask the server to read Polar's state. */
    sync: () => fetchState(true),
    upgrade: (plan: (typeof PAID_PLANS)[number] = "pro") =>
      redirect(() => api.call(startCheckout, { body: { plan } })),
    manage: () => redirect(() => api.call(openBillingPortal)),
  };
});

export type BillingModel = InstanceType<typeof BillingModel>;
