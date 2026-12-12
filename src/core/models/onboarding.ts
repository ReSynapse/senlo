import { createModel, effect, signal, type ReadonlySignal } from "@preact/signals-core";
import { errorMessage, type ApiClient } from "../api/client.ts";
import {
  claimDefaultMailbox,
  getDefaultMailbox,
  registrationInfo,
  PUBLIC_MAIL_LIMITS,
  type defaultMailboxSchema,
} from "../contracts/onboarding.ts";
import type { z } from "zod";
export const RegistrationModel = createModel((api: ApiClient) => {
  const info = signal<z.infer<typeof registrationInfo.response> | null>(null),
    /** The read failed; forms that waited for it show their generic version. */
    failed = signal(false);
  effect(() => {
    const controller = new AbortController();
    // A session read that settles mid-request cancels it (action-proof context);
    // only this model's own abort ends the read. Lazily mounted pages hit this.
    const load = (): Promise<void> =>
      api.call(registrationInfo, { signal: controller.signal }).then(
        (r) => {
          if (!controller.signal.aborted) info.value = r;
        },
        (caught: unknown) => {
          if (!controller.signal.aborted && caught instanceof Error && caught.name === "AbortError")
            return load();
          // The form stays usable with generic recovery guidance.
          if (!controller.signal.aborted) failed.value = true;
        },
      );
    void load();
    return () => controller.abort();
  });
  return { info, failed };
});
export const OnboardingModel = createModel(
  (api: ApiClient, context: ReadonlySignal<string | null>) => {
    const domain = signal<string | null>(null),
      mailbox = signal<z.infer<typeof defaultMailboxSchema> | null>(null),
      canCreate = signal(false),
      dailySendLimit = signal<number>(PUBLIC_MAIL_LIMITS.dailyMessages),
      alias = signal(""),
      status = signal<"idle" | "loading" | "ready" | "error">("idle"),
      busy = signal(false),
      error = signal<string | null>(null),
      uncertain = signal(false),
      /** The address name reserved at signup, created automatically on first visit (ADR 0172). */
      reserved = signal<string | null>(null),
      autoClaimed = signal(false);
    let generation = 0,
      autoTried = false,
      inflight: AbortController | null = null;
    async function load() {
      if (!context.peek() || busy.peek()) return false;
      inflight?.abort();
      const controller = new AbortController(),
        version = generation;
      inflight = controller;
      status.value = "loading";
      error.value = null;
      try {
        const result = await api.call(getDefaultMailbox, { signal: controller.signal });
        if (version !== generation || controller.signal.aborted) return false;
        domain.value = result.domain;
        mailbox.value = result.mailbox;
        canCreate.value = result.canCreate;
        dailySendLimit.value = result.dailySendLimit;
        status.value = "ready";
        uncertain.value = false;
        reserved.value = result.canCreate ? result.reserved : null;
        if (result.canCreate && result.reserved) {
          alias.value = result.reserved;
          // One automatic attempt per account and workspace; exact retries are idempotent,
          // and a refusal leaves the ordinary chooser with the error.
          if (result.verified && !autoTried) {
            autoTried = true;
            inflight = null;
            if (await claim()) autoClaimed.value = true;
          }
        }
        return true;
      } catch (e) {
        if (version === generation && !controller.signal.aborted) {
          status.value = "error";
          error.value = errorMessage(e);
        }
        return false;
      }
    }
    async function claim() {
      if (busy.peek() || !canCreate.peek() || uncertain.peek() || status.peek() !== "ready")
        return false;
      const parsed = claimDefaultMailbox.body.safeParse({ localPart: alias.peek() });
      if (!parsed.success) {
        error.value = parsed.error.issues[0]?.message || "Choose an address.";
        return false;
      }
      const controller = new AbortController(),
        version = generation;
      inflight?.abort();
      inflight = controller;
      busy.value = true;
      error.value = null;
      try {
        const result = await api.call(claimDefaultMailbox, {
          body: parsed.data,
          signal: controller.signal,
        });
        if (version !== generation || controller.signal.aborted) return false;
        mailbox.value = result.mailbox;
        canCreate.value = false;
        return true;
      } catch (e) {
        if (version === generation && !controller.signal.aborted) {
          error.value = errorMessage(e);
          uncertain.value = true;
        }
        return false;
      } finally {
        if (version === generation && !controller.signal.aborted) busy.value = false;
      }
    }
    effect(() => {
      const identity = context.value;
      generation++;
      inflight?.abort();
      domain.value = null;
      mailbox.value = null;
      canCreate.value = false;
      alias.value = "";
      error.value = null;
      busy.value = false;
      uncertain.value = false;
      reserved.value = null;
      autoClaimed.value = false;
      autoTried = false;
      status.value = "idle";
      if (identity) void load();
      return () => {
        generation++;
        inflight?.abort();
      };
    });
    return {
      domain,
      mailbox,
      canCreate,
      dailySendLimit,
      alias,
      status,
      busy,
      error,
      uncertain,
      reserved,
      autoClaimed,
      load,
      claim,
    };
  },
);
