import { computed, createModel, effect, signal, type ReadonlySignal } from "@preact/signals-core";
import { ApiError, errorMessage, type ApiClient } from "../api/client.ts";
import { getMailRouting, updateMailRouting, type MailRouting } from "../contracts/mail-routing.ts";

export const MailRoutingModel = createModel(
  (api: ApiClient, workspace: ReadonlySignal<string | null | undefined>, domainId: string) => {
    const settings = signal<MailRouting | null>(null),
      selectedMailboxId = signal(""),
      status = signal<"idle" | "loading" | "ready" | "error">("idle"),
      busy = signal(false),
      error = signal<string | null>(null),
      notice = signal("");
    let generation = 0,
      reading = 0,
      controller = new AbortController();
    const dirty = computed(
      () => selectedMailboxId.value !== (settings.value?.catchAllMailboxId ?? ""),
    );
    const canSave = computed(
      () =>
        status.value === "ready" &&
        !busy.value &&
        dirty.value &&
        (!selectedMailboxId.value || Boolean(settings.value?.canRoute)),
    );
    const current = (version: number) => version === generation && !controller.signal.aborted;
    async function load() {
      if (!workspace.peek() || busy.peek()) return false;
      const version = generation,
        request = ++reading;
      status.value = "loading";
      error.value = null;
      try {
        const result = await api.call(getMailRouting, {
          params: { id: domainId },
          signal: controller.signal,
        });
        if (!current(version) || request !== reading) return false;
        settings.value = result.routing;
        selectedMailboxId.value = result.routing.catchAllMailboxId ?? "";
        status.value = "ready";
        notice.value = "";
        return true;
      } catch (caught) {
        if (current(version) && request === reading) {
          error.value = errorMessage(caught);
          status.value = "error";
        }
        return false;
      }
    }
    effect(() => {
      const identity = workspace.value;
      generation++;
      reading++;
      controller.abort();
      controller = new AbortController();
      settings.value = null;
      selectedMailboxId.value = "";
      status.value = "idle";
      busy.value = false;
      error.value = null;
      notice.value = "";
      if (identity) void load();
      return () => {
        generation++;
        reading++;
        controller.abort();
      };
    });
    return {
      settings,
      selectedMailboxId,
      status,
      busy,
      error,
      notice,
      dirty,
      canSave,
      load,
      async save() {
        const saved = settings.peek(),
          version = generation;
        if (!workspace.peek() || !saved || !canSave.peek()) return false;
        reading++;
        busy.value = true;
        error.value = null;
        notice.value = "";
        try {
          const result = await api.call(updateMailRouting, {
            params: { id: domainId },
            body: { revision: saved.revision, catchAllMailboxId: selectedMailboxId.peek() || null },
            signal: controller.signal,
          });
          if (!current(version)) return false;
          settings.value = result.routing;
          selectedMailboxId.value = result.routing.catchAllMailboxId ?? "";
          notice.value = result.routing.catchAllMailboxId
            ? "Catch-all saved. Unknown addresses deliver to the selected inbox."
            : "Catch-all is off. Unknown addresses are rejected.";
          return true;
        } catch (caught) {
          if (current(version)) {
            error.value = errorMessage(caught);
            if (
              !(caught instanceof ApiError) ||
              caught.status === 0 ||
              caught.status === 409 ||
              caught.status >= 500
            ) {
              status.value = "error";
              notice.value = "Refresh routing to review the current settings before saving again.";
            }
          }
          return false;
        } finally {
          if (current(version)) busy.value = false;
        }
      },
    };
  },
);
