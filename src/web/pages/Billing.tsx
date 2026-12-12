import { useModel, useSignal, useSignalEffect } from "@preact/signals";
import { Show } from "@preact/signals/utils";
import { useLocation } from "preact-iso";
import { PLANS } from "../../core/contracts/billing.ts";
import { formatStorageBytes } from "../../core/contracts/service-policy.ts";
import { BillingModel } from "../../core/models/billing.ts";
import { Alert } from "../components/Alert.tsx";
import { Button } from "../components/Button.tsx";
import { Card } from "../components/Card.tsx";
import { PageHeader } from "../components/PageHeader.tsx";
import { PlanCards } from "../components/PlanCards.tsx";
import { openExternal } from "../lib/navigation.ts";
import { useServices } from "../services.ts";
import { Loading } from "../components/Loading.tsx";

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

export function Billing() {
  const { api, organizations } = useServices();
  const { query, path, route } = useLocation();
  const billing = useModel(() => new BillingModel(api));

  // Back from Polar checkout: ask the server to read Polar's state now rather
  // than wait for the webhook. The redirect itself never changes the plan.
  // Capture the marker once: dropping it from the URL re-renders this page.
  const returningFromCheckout = useSignal(query.checkout === "success"),
    syncPending = useSignal(returningFromCheckout.peek());
  useSignalEffect(() => {
    if (!organizations.activeId.value) return;
    if (syncPending.peek()) {
      // Sync once, then drop the marker so later visits and org switches load.
      syncPending.value = false;
      route(path, true);
      void billing.sync();
    } else {
      returningFromCheckout.value = false;
      void billing.load();
    }
  });

  async function go(task: () => Promise<string | null>) {
    const url = await task();
    if (url) openExternal(url);
  }

  return (
    <div class="flex flex-col gap-6">
      <PageHeader title="Billing" description="Your organization's plan and usage." />
      <Show when={billing.error}>{(message) => <Alert>{message}</Alert>}</Show>
      <Show
        when={billing.billing}
        fallback={
          billing.status.value === "error" ? (
            <div>
              <Button variant="secondary" onClick={() => void billing.load()}>
                Try again
              </Button>
            </div>
          ) : (
            <Loading label="Loading billing…" />
          )
        }
      >
        {(state) => (
          <>
            <Card>
              <div class="flex flex-wrap items-center justify-between gap-4">
                <div>
                  <p class="text-sm text-muted">Current plan</p>
                  <p class="text-xl font-semibold">{PLANS[state.plan].name}</p>
                  {state.renewsAt && (
                    <p class="text-sm text-muted">
                      {state.cancelAtPeriodEnd ? "Ends" : "Renews"}{" "}
                      {dateFormat.format(new Date(state.renewsAt))}
                      {state.status && state.status !== "active"
                        ? ` · ${state.status.replace("_", " ")}`
                        : ""}
                    </p>
                  )}
                </div>
                <div class="text-sm">
                  <p class="text-muted">Storage</p>
                  <p class="font-medium">
                    {formatStorageBytes(state.storage.usedBytes)} of{" "}
                    {formatStorageBytes(state.storage.quotaBytes)}
                  </p>
                </div>
                {state.canManage && state.plan !== "free" && (
                  <Button
                    variant="secondary"
                    busy={billing.busy.value}
                    onClick={() => void go(billing.manage)}
                  >
                    Manage subscription
                  </Button>
                )}
              </div>
              {returningFromCheckout.value && state.plan === "free" && (
                <p class="mt-4 text-sm text-muted" role="status">
                  Payment received? Your plan updates as soon as Polar confirms it. Refresh in a
                  minute.
                </p>
              )}
            </Card>
            <PlanCards
              current={state.plan}
              action={(plan) =>
                plan === "pro" && state.plan === "free" ? (
                  !state.available ? (
                    <p class="text-sm text-muted">Billing is not configured in this environment.</p>
                  ) : state.canManage ? (
                    <Button
                      busy={billing.busy.value}
                      onClick={() => void go(() => billing.upgrade(plan))}
                    >
                      Upgrade to Pro
                    </Button>
                  ) : (
                    <p class="text-sm text-muted">Ask an owner or admin to upgrade.</p>
                  )
                ) : null
              }
            />
          </>
        )}
      </Show>
    </div>
  );
}
