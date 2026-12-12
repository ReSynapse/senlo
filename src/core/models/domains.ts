import { createModel, effect, signal, type ReadonlySignal } from "@preact/signals-core";
import { errorMessage, type ApiClient } from "../api/client.ts";
import * as c from "../contracts/domains.ts";

export const DomainsModel = createModel(
  (api: ApiClient, workspace: ReadonlySignal<string | null | undefined>) => {
    const orders = signal<c.DomainOrder[]>([]),
      domains = signal<c.Domain[]>([]),
      quote = signal<c.DomainQuote | null>(null),
      busy = signal(false),
      error = signal<string | null>(null),
      status = signal<"idle" | "loading" | "ready" | "error">("idle"),
      defaultDomain = signal(""),
      registrarAvailable = signal(false),
      purchaseAvailable = signal(false),
      mailSetupDomains = signal<string[]>([]),
      mailSetup = signal<Record<string, c.MailSetup>>({}),
      // Counts confirmed writes so dependent views (catch-all routing) can reload.
      revision = signal(0),
      notice = signal("");
    let generation = 0,
      reading = 0;
    let read: AbortController | null = null,
      write: AbortController | null = null;
    async function load() {
      if (!workspace.peek() || busy.peek()) return false;
      const version = generation,
        request = ++reading,
        controller = new AbortController();
      read?.abort();
      read = controller;
      const current = () =>
        version === generation && request === reading && !controller.signal.aborted;
      mailSetup.value = {};
      status.value = "loading";
      error.value = null;
      try {
        const [r, purchases] = await Promise.all([
          api.call(c.listDomains, { signal: controller.signal }),
          api.call(c.listDomainOrders, { signal: controller.signal }),
        ]);
        if (!current()) return false;
        orders.value = purchases.orders;
        domains.value = r.domains;
        defaultDomain.value = r.defaultDomain;
        registrarAvailable.value = r.registrarAvailable;
        purchaseAvailable.value = r.purchaseAvailable;
        mailSetupDomains.value = r.mailSetupDomains ?? [];
        status.value = "ready";
        return true;
      } catch (e) {
        if (current()) {
          error.value = errorMessage(e);
          status.value = "error";
        }
        return false;
      }
    }
    async function run(task: (request: AbortSignal, current: () => boolean) => Promise<void>) {
      if (busy.peek() || !workspace.peek() || status.peek() !== "ready") return false;
      const version = generation,
        controller = new AbortController();
      write = controller;
      // A list started before this write must not overwrite its confirmed result.
      reading++;
      read?.abort();
      const current = () => version === generation && !controller.signal.aborted;
      busy.value = true;
      error.value = null;
      notice.value = "";
      try {
        await task(controller.signal, current);
        return current();
      } catch (e) {
        if (current()) error.value = errorMessage(e);
        return false;
      } finally {
        if (current()) busy.value = false;
      }
    }
    const replace = (row: c.Domain) => {
      domains.value = [...domains.peek().filter((d) => d.id !== row.id), row];
    };
    effect(() => {
      const identity = workspace.value;
      generation++;
      reading++;
      read?.abort();
      write?.abort();
      domains.value = [];
      orders.value = [];
      quote.value = null;
      busy.value = false;
      error.value = null;
      status.value = "idle";
      registrarAvailable.value = false;
      purchaseAvailable.value = false;
      defaultDomain.value = "";
      mailSetupDomains.value = [];
      mailSetup.value = {};
      notice.value = "";
      if (identity) void load();
      return () => {
        generation++;
        reading++;
        read?.abort();
        write?.abort();
      };
    });
    return {
      domains,
      orders,
      quote,
      busy,
      error,
      status,
      defaultDomain,
      registrarAvailable,
      purchaseAvailable,
      mailSetupDomains,
      mailSetup,
      revision,
      notice,
      load,
      async refreshOrder(id: string) {
        const ok = await run(async (request) => {
          await api.call(c.refreshDomainOrder, {
            params: { id },
            body: undefined,
            signal: request,
          });
        });
        if (ok) await load();
        return ok;
      },
      clearQuote() {
        quote.value = null;
      },
      connect(name: string) {
        return run(async (request, current) => {
          const result = await api.call(c.connectDomain, { body: { name }, signal: request });
          if (current()) replace(result.domain);
        });
      },
      verify(id: string) {
        return run(async (request, current) => {
          const result = await api.call(c.verifyDomain, {
            params: { id },
            body: undefined,
            signal: request,
          });
          if (current()) {
            replace(result.domain);
            revision.value++;
          }
        });
      },
      checkExternalSetup(id: string) {
        const row = domains.peek().find((item) => item.id === id);
        if (!row || !mailSetupDomains.peek().includes(row.name)) return Promise.resolve(false);
        return run(async (request, current) => {
          const next = { ...mailSetup.peek() };
          delete next[id];
          mailSetup.value = next;
          const result = await api.call(c.inspectMailSetup, { params: { id }, signal: request });
          if (current()) mailSetup.value = { ...mailSetup.peek(), [id]: result.inspection };
        });
      },
      adoptExternalSetup(id: string, reviewed: c.MailSetup) {
        if (mailSetup.peek()[id] !== reviewed || !reviewed.canAdopt) return Promise.resolve(false);
        return run(async (request, current) => {
          const next = { ...mailSetup.peek() };
          delete next[id];
          mailSetup.value = next;
          const result = await api.call(c.adoptMailSetup, {
            params: { id },
            body: { addresses: [...reviewed.addresses] },
            signal: request,
          });
          if (current()) {
            replace(result.domain);
            mailSetup.value = { ...mailSetup.peek(), [id]: result.inspection };
            revision.value++;
          }
        });
      },
      setup(id: string) {
        return run(async (request, current) => {
          const result = await api.call(c.setupDomain, {
            params: { id },
            body: undefined,
            signal: request,
          });
          if (current()) {
            replace(result.domain);
            revision.value++;
          }
        });
      },
      search(name: string) {
        return run(async (request, current) => {
          quote.value = null;
          const result = await api.call(c.quoteDomain, { body: { name }, signal: request });
          if (current()) quote.value = result.quote;
        });
      },
      async checkout(body: Parameters<typeof api.call<typeof c.domainCheckout>>[1]["body"]) {
        let url: string | null = null;
        const ok = await run(async (request, current) => {
          const result = await api.call(c.domainCheckout, { body, signal: request });
          if (current()) url = result.url;
        });
        return ok ? url : null;
      },
      mailbox(domainId: string, localPart: string, name: string) {
        return run(async (request, current) => {
          const result = await api.call(c.createMailbox, {
            body: { domainId, localPart, name },
            signal: request,
          });
          if (current()) {
            notice.value = `${result.mailbox.address} created.`;
            revision.value++;
          }
        });
      },
    };
  },
);
