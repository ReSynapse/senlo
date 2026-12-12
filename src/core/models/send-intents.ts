import { computed, createModel, effect, signal, type ReadonlySignal } from "@preact/signals-core";
import { z } from "zod";
import { ApiError, errorMessage, type ApiClient } from "../api/client.ts";
import { getSendAttempt } from "../contracts/mail-send.ts";
import { getMail, type Mail } from "../contracts/mail.ts";
import type { MailModel, MailSendReceipt } from "./mail.ts";

/** Supply a platform store with its own namespace, separate from composition. */
export interface SendIntentRecoveryStore {
  read(key: string): string | null;
  write(key: string, value: string): void;
  remove(key: string): void;
  clear?(): void;
}
export const pendingSendIntentSchema = z
  .object({
    intentId: z.uuid(),
    mailId: z.string().min(1).max(64),
    revision: z.number().int().min(0),
  })
  .strict();
export type PendingSendIntent = z.infer<typeof pendingSendIntentSchema>;
export interface SendIntentMail {
  send: MailModel["send"];
  acceptMessage: MailModel["acceptMessage"];
  error: ReadonlySignal<string | null>;
}
const recordsSchema = z.array(pendingSendIntentSchema).max(1000);
const keyFor = (context: string) => `send-intents:v1:${context}`;
class SendIntentError extends Error {}

/** An uncertain transport result keeps its exact intent across reloads. A
 * journal receipt or fresh proof of a superseding draft revision can retire it;
 * a confirmed 404 permits an explicit same-ID retry.
 */
export const SendIntentsModel = createModel(
  (
    api: ApiClient,
    mail: SendIntentMail,
    recovery: SendIntentRecoveryStore,
    newId: () => string,
  ) => {
    const context = signal<string | null>(null),
      pendingRecords = signal<PendingSendIntent[]>([]),
      missing = signal<string[]>([]),
      // The write-ahead record of the send in progress; it only needs the
      // user's attention once that request ends without a receipt.
      inFlight = signal<string | null>(null),
      busy = signal(false),
      ready = signal(false),
      error = signal<string | null>(null),
      status = signal<"idle" | "ready" | "working" | "error">("idle");
    let generation = 0,
      controller = new AbortController();
    effect(() => () => {
      generation++;
      controller.abort();
    });
    const unconfirmedRecords = computed(() =>
      pendingRecords.value.filter((record) => record.intentId !== inFlight.value),
    );
    const missingRecords = computed(() =>
      pendingRecords.value.filter((record) => missing.value.includes(record.intentId)),
    );
    function hasPending(mailId: string) {
      return pendingRecords.value.some((record) => record.mailId === mailId);
    }
    function owned(record: PendingSendIntent) {
      return pendingRecords
        .peek()
        .some(
          (item) =>
            item.intentId === record.intentId &&
            item.mailId === record.mailId &&
            item.revision === record.revision,
        );
    }
    function persist(records: PendingSendIntent[]) {
      const key = context.peek();
      if (!key) throw new SendIntentError("Choose the current workspace before sending.");
      try {
        recordsSchema.parse(records);
        const value = JSON.stringify(records);
        recovery.write(keyFor(key), value);
        if (recovery.read(keyFor(key)) !== value)
          throw new Error("Recovery write was not retained.");
        pendingRecords.value = records;
      } catch {
        ready.value = false;
        throw new SendIntentError(
          "Send recovery could not be saved. No new send can start until recovery storage is available.",
        );
      }
    }
    function reloadLocal() {
      if (busy.peek() || !context.peek()) return false;
      try {
        const stored = recovery.read(keyFor(context.peek()!));
        if (stored && stored.length > 256 * 1024) throw new Error("Oversized recovery record.");
        const records = stored ? recordsSchema.parse(JSON.parse(stored)) : [];
        if (
          new Set(records.map((record) => record.intentId)).size !== records.length ||
          new Set(records.map((record) => record.mailId)).size !== records.length
        )
          throw new Error("Ambiguous recovery records.");
        pendingRecords.value = records;
        missing.value = [];
        ready.value = true;
        status.value = "ready";
        error.value = null;
        return true;
      } catch {
        ready.value = false;
        status.value = "error";
        error.value =
          "Saved send intents could not be read. Restore recovery storage before sending; existing records have been kept.";
        return false;
      }
    }
    function setContext(key: string | null) {
      if (key === context.peek()) return;
      generation++;
      controller.abort();
      controller = new AbortController();
      pendingRecords.value = [];
      missing.value = [];
      inFlight.value = null;
      busy.value = false;
      ready.value = false;
      error.value = null;
      context.value = key;
      status.value = key ? "ready" : "idle";
      if (key) reloadLocal();
    }
    async function run(task: (current: () => boolean, signal: AbortSignal) => Promise<boolean>) {
      if (!context.peek() || !ready.peek() || busy.peek()) return false;
      const version = generation,
        signal = controller.signal,
        current = () => version === generation && !signal.aborted;
      busy.value = true;
      status.value = "working";
      error.value = null;
      try {
        const result = await task(current, signal);
        if (!current()) return false;
        status.value = "ready";
        return result;
      } catch (caught) {
        if (current()) {
          error.value = caught instanceof SendIntentError ? caught.message : errorMessage(caught);
          status.value = "error";
        }
        return false;
      } finally {
        if (current()) busy.value = false;
      }
    }
    function accept(
      record: PendingSendIntent,
      receipt: {
        attempt: MailSendReceipt["attempt"];
        message: Mail | null;
      },
    ) {
      if (
        receipt.attempt.id !== record.intentId ||
        (receipt.attempt.mailId !== null && receipt.attempt.mailId !== record.mailId) ||
        (receipt.message !== null && receipt.message.id !== record.mailId) ||
        receipt.attempt.snapshot.revision !== record.revision
      )
        throw new SendIntentError(
          "This receipt does not match the saved send intent. Keep it for review.",
        );
      if (receipt.message) mail.acceptMessage(receipt.message);
      persist(pendingRecords.peek().filter((item) => item.intentId !== record.intentId));
      missing.value = missing.peek().filter((id) => id !== record.intentId);
      if (
        receipt.attempt.state === "not_accepted" &&
        receipt.attempt.reason === "provider_attachment_limit"
      ) {
        error.value =
          "The email exceeds the provider’s limits. Remove or reduce attachments and send again.";
        return false;
      }
      if (receipt.attempt.state !== "accepted") {
        error.value =
          receipt.attempt.state === "conflict"
            ? "Provider acceptance evidence conflicts with an earlier review. Check both attempts before sending again."
            : receipt.attempt.state === "not_accepted"
              ? "This send was not accepted. Review the saved draft and delivery journal before starting a new send."
              : "Provider acceptance is not confirmed. Review this draft's delivery journal before sending again.";
        return false;
      }
      return true;
    }
    async function dispatch(
      record: PendingSendIntent,
      current: () => boolean,
      signal: AbortSignal,
    ) {
      missing.value = missing.peek().filter((id) => id !== record.intentId);
      const receipt = await mail.send(
        record.mailId,
        {
          intentId: record.intentId,
          revision: record.revision,
        },
        signal,
      );
      if (!current()) return false;
      if (!receipt) {
        error.value =
          mail.error.peek() ||
          "The send result is unknown. Check the saved intent before retrying; no new send has been started.";
        return false;
      }
      return accept(record, receipt);
    }
    return {
      context,
      pendingRecords,
      unconfirmedRecords,
      missing,
      missingRecords,
      busy,
      ready,
      status,
      error,
      setContext,
      reloadLocal,
      hasPending,
      send(saved: Mail) {
        if (hasPending(saved.id)) {
          error.value = "This draft already has a saved send intent. Check it before retrying.";
          return Promise.resolve(false);
        }
        return run(async (current, signal) => {
          if (
            saved.folder !== "drafts" ||
            saved.deliveryState !== "idle" ||
            !z.number().int().min(0).safeParse(saved.sendRevision).success
          )
            throw new SendIntentError("Refresh and review an idle saved draft before sending.");
          const record = pendingSendIntentSchema.parse({
            intentId: newId(),
            mailId: saved.id,
            revision: saved.sendRevision,
          });
          persist([...pendingRecords.peek(), record]);
          inFlight.value = record.intentId;
          try {
            return await dispatch(record, current, signal);
          } finally {
            if (inFlight.peek() === record.intentId) inFlight.value = null;
          }
        });
      },
      check(record: PendingSendIntent) {
        if (!owned(record)) return Promise.resolve(false);
        return run(async (current, signal) => {
          missing.value = missing.peek().filter((id) => id !== record.intentId);
          try {
            const receipt = await api.call(getSendAttempt, {
              params: { id: record.intentId },
              signal,
            });
            return current() ? accept(record, receipt) : false;
          } catch (caught) {
            if (!current()) return false;
            if (caught instanceof ApiError && caught.status === 404) {
              missing.value = [...new Set([...missing.peek(), record.intentId])];
              error.value =
                "No server journal receipt was found. You may explicitly retry this same saved send intent.";
              return false;
            }
            throw caught;
          }
        });
      },
      retry(record: PendingSendIntent) {
        if (!owned(record) || !missing.peek().includes(record.intentId))
          return Promise.resolve(false);
        return run(async (current, signal) => {
          // Reverify local durability before the human-authorized retry too.
          persist(pendingRecords.peek());
          return dispatch(record, current, signal);
        });
      },
      retireSuperseded(record: PendingSendIntent) {
        if (!owned(record) || !missing.peek().includes(record.intentId))
          return Promise.resolve(false);
        return run(async (current, signal) => {
          try {
            const receipt = await api.call(getSendAttempt, {
              params: { id: record.intentId },
              signal,
            });
            return current() ? accept(record, receipt) : false;
          } catch (caught) {
            if (!current()) return false;
            if (!(caught instanceof ApiError && caught.status === 404)) throw caught;
          }
          const { message } = await api.call(getMail, {
            params: { id: record.mailId },
            signal,
          });
          if (!current()) return false;
          if (
            message.id !== record.mailId ||
            message.folder !== "drafts" ||
            message.deliveryState !== "idle" ||
            message.sendRevision <= record.revision
          )
            throw new SendIntentError(
              "This saved request has not been superseded by a newer idle draft. Keep it and review its delivery status.",
            );
          const records = pendingRecords.peek();
          try {
            persist(records.filter((item) => item.intentId !== record.intentId));
          } catch (caught) {
            // Preserve recovery even when a removal write succeeded but its
            // readback failed. In-memory records stay blocked until verified.
            try {
              recovery.write(keyFor(context.peek()!), JSON.stringify(records));
            } catch {
              // An unavailable store cannot be repaired here; keep local state.
            }
            throw caught;
          }
          missing.value = missing.peek().filter((id) => id !== record.intentId);
          mail.acceptMessage(message);
          return true;
        });
      },
      logout() {
        const key = context.peek();
        setContext(null);
        try {
          if (recovery.clear) recovery.clear();
          else if (key) recovery.remove(keyFor(key));
        } catch {
          error.value = "Saved send-intent recovery could not be cleared.";
        }
      },
    };
  },
);
export type SendIntentsModel = InstanceType<typeof SendIntentsModel>;
