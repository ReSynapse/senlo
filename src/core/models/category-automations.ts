import { computed, createModel, effect, signal, type ReadonlySignal } from "@preact/signals-core";
import type { ApiClient } from "../api/client.ts";
import {
  listForwardDestinations,
  listForwardRules,
  type ForwardRule,
} from "../contracts/mail-forwarding.ts";
import type { MailModel } from "./mail.ts";

/** A forwarding rule conditioned on a category, as the category shows it. */
export type CategoryAutomation = { id: string; name: string; enabled: boolean; to: string };

/** Pages read at most; a workspace holds up to 100 rules and 20 destinations. */
const MAX_PAGES = 5;

/**
 * The forwarding each category runs (ADR 0103), its only automation since
 * archive on arrival was retired (ADR 0250). Only owners and admins can read
 * forwarding, so the map stays empty for members.
 * A failed read hides the summary, never mail.
 */
export const CategoryAutomationsModel = createModel(
  (api: ApiClient, mail: MailModel, canManage: ReadonlySignal<boolean>) => {
    const rules = signal<ForwardRule[]>([]),
      destinations = signal<Map<string, string>>(new Map());
    let key: string | null = null,
      inflight: AbortController | null = null;

    async function load() {
      inflight?.abort();
      const current = key;
      if (!current) return;
      const controller = new AbortController(),
        signal = controller.signal;
      inflight = controller;
      try {
        const found: ForwardRule[] = [],
          addresses = new Map<string, string>();
        let cursor: string | undefined;
        for (let page = 0; page < MAX_PAGES; page++) {
          const r: { rules: ForwardRule[]; nextCursor: string | null } = await api.call(
            listForwardRules,
            { query: { cursor }, signal },
          );
          found.push(...r.rules);
          if (!r.nextCursor) break;
          cursor = r.nextCursor;
        }
        cursor = undefined;
        for (let page = 0; page < MAX_PAGES; page++) {
          const r: { destinations: { id: string; address: string }[]; nextCursor: string | null } =
            await api.call(listForwardDestinations, { query: { cursor }, signal });
          for (const d of r.destinations) addresses.set(d.id, d.address);
          if (!r.nextCursor) break;
          cursor = r.nextCursor;
        }
        if (signal.aborted || key !== current) return;
        rules.value = found;
        destinations.value = addresses;
      } catch {
        if (!signal.aborted && key === current) rules.value = [];
      }
    }

    effect(() => {
      const ready = mail.readyContext.value,
        manage = canManage.value,
        next = ready && manage ? ready : null;
      if (next === key) return;
      key = next;
      rules.value = [];
      destinations.value = new Map();
      if (next) void load();
    });
    effect(() => () => inflight?.abort());

    const byCategory = computed(() => {
      const map = new Map<string, CategoryAutomation[]>();
      for (const rule of rules.value) {
        if (!rule.categoryId) continue;
        const list = map.get(rule.categoryId) ?? [];
        list.push({
          id: rule.id,
          name: rule.name,
          enabled: rule.enabled,
          to: destinations.value.get(rule.destinationId) ?? "a forwarding address",
        });
        map.set(rule.categoryId, list);
      }
      return map;
    });

    return { byCategory, canManage, reload: load };
  },
);
export type CategoryAutomationsModel = InstanceType<typeof CategoryAutomationsModel>;

/** Where a category's new automation starts: the forwarding rule form, preset. */
export function automateCategoryHref(categoryId: string) {
  return `/app/automations/forwarding?category=${encodeURIComponent(categoryId)}#new-rule`;
}

/**
 * One line for what a category does to new mail: "Forwards to a@b.c",
 * "Forwarding paused", or "" when nothing is set.
 */
export function automationSummary(list: readonly CategoryAutomation[]) {
  const live = list.filter((a) => a.enabled);
  return live.length
    ? live.length === 1
      ? `Forwards to ${live[0]!.to}`
      : `Forwards to ${live.length} addresses`
    : list.length
      ? "Forwarding paused"
      : "";
}
