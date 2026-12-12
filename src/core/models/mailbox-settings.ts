import { computed, createModel, effect, signal, type ReadonlySignal } from "@preact/signals-core";
import { ApiError, errorMessage, type ApiClient } from "../api/client.ts";
import {
  listMailboxSettings,
  updateAutoReply,
  updateSignature,
  type MailboxSettings,
} from "../contracts/mailbox-settings.ts";

/** Start and end of an automatic reply as the dates a person picks. */
export interface AutoReplyDates {
  /** `YYYY-MM-DD`, or "" for "from now" and "until I turn it off". */
  firstDay: string;
  lastDay: string;
}
/** The platform converts between picked dates and instants in a time zone. */
export interface AutoReplyClock {
  timezone(): string;
  /** First instant of `date` in `timezone`. */
  startOfDay(date: string, timezone: string): number;
  /** The date an instant falls on in `timezone`. */
  dateOf(instant: number, timezone: string): string;
  /** The day after `date`. */
  nextDay(date: string): string;
}

interface Draft {
  signature: string;
  signatureLogoUrl: string;
  enabled: boolean;
  subject: string;
  body: string;
  firstDay: string;
  lastDay: string;
}

/**
 * Signature and automatic reply for every mailbox of the workspace (ADRs 0231,
 * 0232). Each load belongs to one workspace context; a reply for an earlier one
 * is discarded. Edits stay local until saved, and a refused save keeps them.
 */
export const MailboxSettingsModel = createModel(
  (
    api: ApiClient,
    context: ReadonlySignal<string | null | undefined>,
    clock: AutoReplyClock,
    onSignature?: (mailboxId: string, signature: string, logo: string | null) => void,
  ) => {
    const mailboxes = signal<MailboxSettings[]>([]),
      status = signal<"idle" | "loading" | "ready" | "error">("idle"),
      error = signal<string | null>(null),
      busy = signal<string | null>(null),
      selectedId = signal(""),
      draft = signal<Draft | null>(null),
      notice = signal(""),
      saveError = signal<string | null>(null),
      /** Which card the notice or error belongs to. */
      outcomeOf = signal<"signature" | "auto-reply" | null>(null),
      stale = signal(false);
    let generation = 0,
      controller = new AbortController();
    const current = (version: number) => version === generation && !controller.signal.aborted;
    const selected = computed(
      () => mailboxes.value.find((box) => box.mailboxId === selectedId.value) ?? null,
    );

    function dates(settings: MailboxSettings): AutoReplyDates {
      const { startsAt, endsAt, timezone } = settings.autoReply,
        zone = timezone || clock.timezone();
      try {
        return {
          firstDay: startsAt === null ? "" : clock.dateOf(startsAt, zone),
          // The end is exclusive: the last day is the one before it.
          lastDay: endsAt === null ? "" : clock.dateOf(endsAt - 1, zone),
        };
      } catch {
        return { firstDay: "", lastDay: "" };
      }
    }
    function draftOf(settings: MailboxSettings): Draft {
      return {
        signature: settings.signature,
        signatureLogoUrl: settings.signatureLogoUrl ?? "",
        enabled: settings.autoReply.enabled,
        subject: settings.autoReply.subject,
        body: settings.autoReply.body,
        ...dates(settings),
      };
    }
    const signatureDirty = computed(() => {
      const box = selected.value,
        edit = draft.value;
      return Boolean(
        box &&
        edit &&
        (edit.signature.trim() !== box.signature ||
          edit.signatureLogoUrl.trim() !== (box.signatureLogoUrl ?? "")),
      );
    });
    const autoReplyDirty = computed(() => {
      const box = selected.value,
        edit = draft.value;
      if (!box || !edit) return false;
      const saved = draftOf(box);
      return (
        edit.enabled !== saved.enabled ||
        edit.subject.trim() !== saved.subject ||
        edit.body.trim() !== saved.body ||
        edit.firstDay !== saved.firstDay ||
        edit.lastDay !== saved.lastDay
      );
    });
    const dirty = computed(() => signatureDirty.value || autoReplyDirty.value);
    /** Why the automatic reply cannot be saved as written, before asking the server. */
    const autoReplyProblem = computed(() => {
      const edit = draft.value;
      if (!edit) return null;
      if (edit.enabled && !edit.body.trim()) return "Write the reply before turning it on.";
      if (edit.firstDay && edit.lastDay && edit.lastDay < edit.firstDay)
        return "The last day must be on or after the first day.";
      return null;
    });

    function choose(id: string) {
      const box = mailboxes.peek().find((item) => item.mailboxId === id);
      if (!box || busy.peek()) return false;
      selectedId.value = id;
      draft.value = draftOf(box);
      notice.value = "";
      saveError.value = null;
      return true;
    }
    function adopt(settings: MailboxSettings) {
      mailboxes.value = mailboxes
        .peek()
        .map((box) => (box.mailboxId === settings.mailboxId ? settings : box));
    }
    async function load(options: { quiet?: boolean } = {}) {
      if (!context.peek() || busy.peek()) return false;
      const version = generation;
      if (!options.quiet) status.value = "loading";
      error.value = null;
      try {
        const result = await api.call(listMailboxSettings, { signal: controller.signal });
        if (!current(version)) return false;
        mailboxes.value = result.mailboxes;
        status.value = "ready";
        stale.value = false;
        const keep = result.mailboxes.find((box) => box.mailboxId === selectedId.peek()),
          first =
            keep ??
            result.mailboxes.find((box) => box.mailboxId === result.preferredMailboxId) ??
            result.mailboxes.find((box) => box.yours) ??
            result.mailboxes.find((box) => box.canEdit) ??
            result.mailboxes[0];
        // A quiet reload never replaces text someone is editing.
        if (first && !(options.quiet && keep && dirty.peek())) {
          selectedId.value = first.mailboxId;
          draft.value = draftOf(first);
        }
        if (!first) {
          selectedId.value = "";
          draft.value = null;
        }
        return true;
      } catch (caught) {
        if (current(version) && !options.quiet) {
          error.value = errorMessage(caught);
          status.value = "error";
        }
        return false;
      }
    }
    effect(() => {
      const identity = context.value;
      generation++;
      controller.abort();
      controller = new AbortController();
      mailboxes.value = [];
      selectedId.value = "";
      draft.value = null;
      status.value = "idle";
      busy.value = null;
      error.value = null;
      saveError.value = null;
      notice.value = "";
      stale.value = false;
      if (identity) void load();
      return () => {
        generation++;
        controller.abort();
      };
    });
    function update(fields: Partial<Draft>) {
      const edit = draft.peek();
      if (!edit || busy.peek()) return;
      draft.value = { ...edit, ...fields };
      notice.value = "";
    }
    async function save<T>(
      kind: "signature" | "auto-reply",
      request: () => Promise<T>,
      done: (result: T) => string,
    ) {
      const version = generation;
      busy.value = kind;
      outcomeOf.value = kind;
      saveError.value = null;
      notice.value = "";
      try {
        const result = await request();
        if (!current(version)) return false;
        notice.value = done(result);
        return true;
      } catch (caught) {
        if (current(version)) {
          saveError.value = errorMessage(caught);
          // Someone else saved first, or the outcome is unknown: review the current settings.
          if (
            !(caught instanceof ApiError) ||
            caught.status === 0 ||
            caught.status === 409 ||
            caught.status >= 500
          )
            stale.value = true;
        }
        return false;
      } finally {
        if (current(version)) busy.value = null;
      }
    }

    return {
      mailboxes,
      status,
      error,
      busy,
      selectedId,
      selected,
      draft,
      notice,
      saveError,
      outcomeOf,
      stale,
      dirty,
      signatureDirty,
      autoReplyDirty,
      autoReplyProblem,
      choose,
      load,
      update,
      /** Loads the current settings again and drops local edits. */
      async reload() {
        if (busy.peek()) return false;
        draft.value = null;
        saveError.value = null;
        return load();
      },
      saveSignature() {
        const box = selected.peek(),
          edit = draft.peek();
        if (!context.peek() || !box?.canEdit || !edit || busy.peek() || stale.peek())
          return Promise.resolve(false);
        return save(
          "signature",
          () =>
            api.call(updateSignature, {
              params: { id: box.mailboxId },
              body: {
                signature: edit.signature,
                ...(edit.signatureLogoUrl.trim() !== (box.signatureLogoUrl ?? "")
                  ? { signatureLogoUrl: edit.signatureLogoUrl.trim() || null }
                  : {}),
              },
              signal: controller.signal,
            }),
          ({ settings }) => {
            adopt(settings);
            const now = draft.peek();
            if (now && selectedId.peek() === settings.mailboxId)
              draft.value = {
                ...now,
                signature: settings.signature,
                signatureLogoUrl: settings.signatureLogoUrl ?? "",
              };
            onSignature?.(
              settings.mailboxId,
              settings.signature,
              settings.signatureLogoUrl ?? null,
            );
            return settings.signature ? "Signature saved." : "Signature removed.";
          },
        );
      },
      saveAutoReply() {
        const box = selected.peek(),
          edit = draft.peek();
        if (!context.peek() || !box?.canEdit || !edit || busy.peek() || stale.peek())
          return Promise.resolve(false);
        if (autoReplyProblem.peek()) {
          outcomeOf.value = "auto-reply";
          saveError.value = autoReplyProblem.peek();
          return Promise.resolve(false);
        }
        // Dates keep the zone they were picked in; new dates use this device's zone.
        const timezone = box.autoReply.timezone || clock.timezone();
        let startsAt: number | null, endsAt: number | null;
        try {
          startsAt = edit.firstDay ? clock.startOfDay(edit.firstDay, timezone) : null;
          endsAt = edit.lastDay ? clock.startOfDay(clock.nextDay(edit.lastDay), timezone) : null;
        } catch {
          outcomeOf.value = "auto-reply";
          saveError.value = "Choose valid dates.";
          return Promise.resolve(false);
        }
        return save(
          "auto-reply",
          () =>
            api.call(updateAutoReply, {
              params: { id: box.mailboxId },
              body: {
                revision: box.autoReply.revision,
                enabled: edit.enabled,
                subject: edit.subject,
                body: edit.body,
                startsAt,
                endsAt,
                timezone,
              },
              signal: controller.signal,
            }),
          ({ settings }) => {
            adopt(settings);
            const now = draft.peek();
            if (now && selectedId.peek() === settings.mailboxId)
              draft.value = { ...draftOf(settings), signature: now.signature };
            const reply = settings.autoReply;
            return !reply.enabled
              ? "Automatic reply is off."
              : reply.active
                ? "Automatic reply is on."
                : "Automatic reply saved for its dates.";
          },
        );
      },
    };
  },
);
export type MailboxSettingsModel = InstanceType<typeof MailboxSettingsModel>;
