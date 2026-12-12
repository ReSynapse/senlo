import type { ComponentChildren } from "preact";
import { PLANS, type PlanId } from "../../core/contracts/billing.ts";

interface PlanCardsProps {
  /** Highlights the organization's current plan inside the app. */
  current?: PlanId;
  /** Renders the call to action for each plan. */
  action: (plan: PlanId) => ComponentChildren;
}

export function PlanCards({ current, action }: PlanCardsProps) {
  return (
    <div class="grid gap-4 sm:grid-cols-2">
      {(Object.keys(PLANS) as PlanId[]).map((id) => {
        const plan = PLANS[id];
        const featured = id === "pro";
        return (
          <section
            key={id}
            aria-label={`${plan.name} plan`}
            class={`flex flex-col rounded-card border bg-surface p-6 ${featured ? "border-accent" : "border-line"}`}
          >
            <div class="flex items-center justify-between">
              <h3 class="text-lg font-semibold">{plan.name}</h3>
              {current === id && <span class="text-xs font-medium text-accent">Current plan</span>}
            </div>
            <p class="mt-1 text-sm text-muted">{plan.description}</p>
            <p class="mt-4">
              <span class="text-3xl font-semibold">{plan.price ?? "Not announced"}</span>
              {plan.interval && <span class="text-sm text-muted"> / {plan.interval}</span>}
            </p>
            <ul class="mt-4 flex flex-1 flex-col gap-2 text-sm">
              {plan.features.map((feature) => (
                <li key={feature}>✓ {feature}</li>
              ))}
            </ul>
            <div class="mt-6">{action(id)}</div>
          </section>
        );
      })}
    </div>
  );
}
