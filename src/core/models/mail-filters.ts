import { computed, createModel, effect, signal, type ReadonlySignal } from "@preact/signals-core";
import { ApiError, errorMessage, type ApiClient } from "../api/client.ts";
import { getMail, listCategories, listMailboxes } from "../contracts/mail.ts";
import {
  createMailFilter,
  listMailFilters,
  mailFilterInput,
  removeMailFilter,
  reorderMailFilters,
  retryAutomationCall,
  rotateEndpointSecret,
  updateMailFilter,
  type AutomationCall,
  type MailFilter,
} from "../contracts/mail-filters.ts";
import {
  listForwardDestinations,
  listForwardRules,
  removeForwardRule,
  updateForwardRule,
  type ForwardRule,
} from "../contracts/mail-forwarding.ts";

type Named = { id: string; name: string };
/** A signing secret, shown once after the write that made it. */
export type ShownSecret = { filterId: string; name: string; value: string };
/** The filter in the editor changed on the server since it was opened. The
 * editor keeps the person's edits until they choose a side. */
export type FilterConflict = { kind: "changed"; saved: MailFilter } | { kind: "removed" };
/** Only for validating the editor before an ID is chosen. */
const DRAFT_ID = "00000000-0000-4000-8000-000000000000";

/**
 * The workspace's automations and one editor (ADR 0233, 0251). `context` is
 * the settled account and workspace, or null: every read and write is bound to
 * the context it started in, and a reply for an earlier one is dropped. Every
 * member reads the list; `canManage` comes from the server. For owners and
 * admins the list also carries the workspace's forwarding rules, which keep
 * their own store and editor (docs/automations.md#forward-to-an-address).
 */
export const MailFiltersModel = createModel(
  (api: ApiClient, context: ReadonlySignal<string | null>, newId: () => string) => {
    const filters = signal<MailFilter[]>([]),
      canManage = signal(false),
      categories = signal<Named[]>([]),
      mailboxes = signal<{ id: string; address: string }[]>([]),
      status = signal<"idle" | "loading" | "ready" | "error">("idle"),
      busy = signal(false),
      error = signal<string | null>(null),
      notice = signal<string | null>(null),
      errors = signal<{
        name?: string;
        conditions?: string;
        actions?: string;
        endpointUrl?: string;
      }>({}),
      conflict = signal<FilterConflict | null>(null),
      secret = signal<ShownSecret | null>(null),
      forwardRules = signal<ForwardRule[]>([]),
      forwardDestinations = signal<{ id: string; address: string; verified: boolean }[]>([]),
      /** More forwarding rules exist than the first page shows. */
      forwardMore = signal(false);

    // The editor. `editing` names the saved filter being changed; null adds one.
    const editing = signal<MailFilter | null>(null),
      name = signal(""),
      mailboxId = signal(""),
      from = signal(""),
      fromMatch = signal<"contains" | "is">("contains"),
      recipientContains = signal(""),
      subjectContains = signal(""),
      bodyContains = signal(""),
      hasAttachment = signal(false),
      categoryId = signal(""),
      trash = signal(false),
      star = signal(false),
      markRead = signal(false),
      callEndpoint = signal(false),
      endpointUrl = signal("");
    // A create keeps its ID and exact content until its outcome is known, so a
    // retry cannot add a second filter. `unknown` marks a lost reply.
    let pending: { id: string; body: string; unknown: boolean } | null = null,
      key: string | null = null,
      inflight: AbortController | null = null;

    function reset() {
      editing.value = null;
      conflict.value = null;
      pending = null;
      name.value = "";
      mailboxId.value = "";
      from.value = "";
      fromMatch.value = "contains";
      recipientContains.value = "";
      subjectContains.value = "";
      bodyContains.value = "";
      hasAttachment.value = false;
      categoryId.value = "";
      trash.value = false;
      star.value = false;
      markRead.value = false;
      callEndpoint.value = false;
      endpointUrl.value = "";
      errors.value = {};
    }

    function edit(filter: MailFilter) {
      reset();
      editing.value = filter;
      name.value = filter.name;
      mailboxId.value = filter.mailboxId ?? "";
      from.value = filter.conditions.from;
      fromMatch.value = filter.conditions.fromMatch;
      recipientContains.value = filter.conditions.recipientContains;
      subjectContains.value = filter.conditions.subjectContains;
      bodyContains.value = filter.conditions.bodyContains;
      hasAttachment.value = filter.conditions.hasAttachment;
      categoryId.value = filter.actions.categoryId ?? "";
      trash.value = filter.actions.trash;
      star.value = filter.actions.star;
      markRead.value = filter.actions.markRead;
      callEndpoint.value = Boolean(filter.actions.endpointUrl);
      endpointUrl.value = filter.actions.endpointUrl ?? "";
      error.value = null;
      notice.value = null;
    }

    /** Starts a new filter from a message's sender and subject. */
    function prefill(message: { from: string; subject: string }) {
      reset();
      from.value = message.from;
      fromMatch.value = "is";
      subjectContains.value = message.subject;
      name.value = `Mail from ${message.from}`.slice(0, 100);
    }

    /** After the list is replaced by the server's: has the edited filter moved on? */
    function reconcile() {
      const target = editing.peek();
      if (!target) return;
      const saved = filters.peek().find((row) => row.id === target.id);
      conflict.value = !saved
        ? { kind: "removed" }
        : saved.revision !== target.revision
          ? { kind: "changed", saved }
          : null;
    }

    /** True once the server's list is in place. */
    async function load(options: { quiet?: boolean } = {}) {
      inflight?.abort();
      const current = key;
      if (!current) return false;
      const controller = new AbortController(),
        signal = controller.signal;
      inflight = controller;
      if (!options.quiet) status.value = "loading";
      try {
        const [saved, cats, boxes] = await Promise.all([
          api.call(listMailFilters, { signal }),
          api.call(listCategories, { signal }),
          api.call(listMailboxes, { signal }),
        ]);
        if (signal.aborted || key !== current) return false;
        filters.value = saved.filters;
        canManage.value = saved.canManage;
        categories.value = cats.categories.map(({ id, name }) => ({ id, name }));
        mailboxes.value = boxes.mailboxes.map(({ id, address }) => ({ id, address }));
        status.value = "ready";
        if (!options.quiet) error.value = null;
        reconcile();
        if (saved.canManage) void loadForwarding(current, signal);
        else forwardRules.value = [];
        return true;
      } catch (caught) {
        if (signal.aborted || key !== current) return false;
        if (!options.quiet) {
          status.value = "error";
          error.value = errorMessage(caught);
        }
        return false;
      }
    }

    /** Forwarding rules join the list for owners and admins. A failure leaves
     * them out quietly: the Forwarding page shows its own errors. */
    async function loadForwarding(current: string, signal: AbortSignal) {
      try {
        const [rules, destinations] = await Promise.all([
          api.call(listForwardRules, { query: {}, signal }),
          api.call(listForwardDestinations, { query: {}, signal }),
        ]);
        if (signal.aborted || key !== current) return;
        forwardRules.value = rules.rules;
        forwardMore.value = rules.nextCursor !== null;
        forwardDestinations.value = destinations.destinations.map(({ id, address, state }) => ({
          id,
          address,
          verified: state === "verified",
        }));
      } catch {
        // The automations list stands on its own.
      }
    }

    /** Opens the editor on a message's sender and subject; the ID is all the link carries. */
    async function loadLike(mailId: string) {
      const current = key;
      if (!current) return;
      try {
        const { message } = await api.call(getMail, { params: { id: mailId } });
        if (key !== current || editing.peek()) return;
        prefill({ from: message.from, subject: message.subject });
      } catch {
        // The message is gone or not this workspace's: the empty editor stays.
      }
    }

    effect(() => {
      const next = context.value;
      if (next === key) return;
      key = next;
      inflight?.abort();
      filters.value = [];
      categories.value = [];
      mailboxes.value = [];
      forwardRules.value = [];
      forwardDestinations.value = [];
      forwardMore.value = false;
      secret.value = null;
      canManage.value = false;
      busy.value = false;
      error.value = null;
      notice.value = null;
      status.value = next ? "loading" : "idle";
      reset();
      if (next) void load();
    });
    effect(() => () => inflight?.abort());

    function draft() {
      return {
        mailboxId: mailboxId.peek() || null,
        name: name.peek(),
        enabled: editing.peek()?.enabled ?? true,
        conditions: {
          from: from.peek(),
          fromMatch: fromMatch.peek(),
          recipientContains: recipientContains.peek(),
          subjectContains: subjectContains.peek(),
          bodyContains: bodyContains.peek(),
          hasAttachment: hasAttachment.peek(),
        },
        actions: {
          categoryId: categoryId.peek() || null,
          trash: trash.peek(),
          star: star.peek(),
          markRead: markRead.peek(),
          endpointUrl: callEndpoint.peek() ? endpointUrl.peek().trim() : null,
        },
      };
    }

    /** One write bound to the context it started in. After a failure whose
     * cause may be newer server state, the list reloads so the next attempt
     * starts from what is saved; `failed` can settle the outcome instead. */
    async function write<T>(
      action: () => Promise<T>,
      done: (result: T) => void,
      failed?: (caught: unknown) => Promise<void>,
    ) {
      const current = key;
      if (!current || busy.peek() || !canManage.peek()) return false;
      busy.value = true;
      error.value = null;
      notice.value = null;
      try {
        const result = await action();
        if (key !== current) return false;
        done(result);
        return true;
      } catch (caught) {
        if (key !== current) return false;
        error.value = errorMessage(caught);
        if (failed) await failed(caught);
        else if (!(caught instanceof ApiError) || caught.status === 409)
          await load({ quiet: true });
        return false;
      } finally {
        if (key === current) busy.value = false;
      }
    }

    const ADDED = "Automation added. It acts on new mail.";
    /** Keeps a secret the server showed once, until the person closes it. */
    function showSecret(filter: MailFilter, value: string | undefined) {
      if (value) secret.value = { filterId: filter.id, name: filter.name, value };
    }

    async function save(): Promise<boolean> {
      // A filter that changed elsewhere waits for the person's choice.
      if (conflict.peek() || busy.peek()) return false;
      const target = editing.peek();
      const parsed = mailFilterInput.safeParse({ id: DRAFT_ID, ...draft() });
      const unaddressed = callEndpoint.peek() && !endpointUrl.peek().trim();
      if (!parsed.success || unaddressed) {
        const found: {
          name?: string;
          conditions?: string;
          actions?: string;
          endpointUrl?: string;
        } = {};
        if (unaddressed) found.endpointUrl = "Enter the address to call.";
        for (const issue of parsed.success ? [] : parsed.error.issues) {
          const field = issue.path[0];
          if (field === "name") found.name ??= "Name this automation.";
          else if (field === "conditions")
            found.conditions ??=
              issue.path.length > 1 ? "That condition is too long." : issue.message;
          else if (field === "actions" && issue.path[1] === "endpointUrl")
            found.endpointUrl ??= issue.message;
          else if (field === "actions") found.actions ??= issue.message;
        }
        errors.value = found;
        return false;
      }
      errors.value = {};
      const { id: _draft, ...body } = parsed.data;
      if (target)
        return write(
          () =>
            api.call(updateMailFilter, {
              params: { id: target.id },
              body: { ...body, revision: target.revision },
            }),
          ({ filter, endpointSecret }) => {
            filters.value = filters.peek().map((row) => (row.id === filter.id ? filter : row));
            notice.value = "Automation saved.";
            reset();
            showSecret(filter, endpointSecret);
          },
          async (caught) => {
            if (caught instanceof ApiError && caught.status !== 409 && caught.status !== 404)
              return;
            // Someone else saved or removed it: keep the edits and show the choice.
            if ((await load({ quiet: true })) && conflict.peek()) error.value = null;
          },
        );

      const content = JSON.stringify(body);
      if (pending && pending.body !== content) {
        // These are different choices than the save whose reply was lost. That
        // outcome must be known before another filter is created.
        if (pending.unknown) {
          const current = key,
            earlier = pending.id;
          busy.value = true;
          const known = await load({ quiet: true });
          if (key !== current) return false;
          busy.value = false;
          if (!known) {
            error.value = "Couldn’t check whether your earlier save went through. Try again.";
            return false;
          }
          const saved = filters.peek().find((row) => row.id === earlier);
          if (saved) {
            // It went through: these edits change that filter.
            pending = null;
            editing.value = saved;
            return save();
          }
        }
        pending = null;
      }
      const attempt = (pending ??= { id: newId(), body: content, unknown: false });
      return write(
        () => api.call(createMailFilter, { body: { id: attempt.id, ...body } }),
        ({ filter, endpointSecret }) => {
          filters.value = [...filters.peek().filter((row) => row.id !== filter.id), filter];
          reset();
          notice.value = ADDED;
          showSecret(filter, endpointSecret);
        },
        async (caught) => {
          // A refusal means nothing was created; anything else is unknown.
          if (caught instanceof ApiError && caught.status < 500) {
            if (pending === attempt) pending = null;
            if (caught.status === 409) await load({ quiet: true });
            return;
          }
          attempt.unknown = true;
          // The reply may be all that was lost: the list tells.
          if (
            (await load({ quiet: true })) &&
            pending === attempt &&
            filters.peek().some((row) => row.id === attempt.id)
          ) {
            reset();
            error.value = null;
            notice.value = ADDED;
          }
        },
      );
    }

    /** Saves the editor's content over the filter as it is saved now, or as a
     * new filter when it was removed. */
    function keepMine() {
      const found = conflict.peek();
      if (!found) return Promise.resolve(false);
      conflict.value = null;
      if (found.kind === "changed") editing.value = found.saved;
      else {
        editing.value = null;
        pending = null;
      }
      return save();
    }

    /** Drops the editor's content for the saved filter, or closes the editor
     * when the filter was removed. */
    function takeSaved() {
      const found = conflict.peek();
      if (!found) return;
      if (found.kind === "changed") edit(found.saved);
      else reset();
    }

    function setEnabled(filter: MailFilter, enabled: boolean) {
      const {
        id,
        revision,
        position: _position,
        createdAt: _createdAt,
        calls: _calls,
        ...body
      } = filter;
      return write(
        () => api.call(updateMailFilter, { params: { id }, body: { ...body, enabled, revision } }),
        ({ filter: saved }) => {
          filters.value = filters.peek().map((row) => (row.id === saved.id ? saved : row));
          if (editing.peek()?.id === saved.id) editing.value = saved;
          notice.value = enabled ? "Automation turned on." : "Automation turned off.";
        },
      );
    }

    /** A new signing secret, shown once; the old one stops verifying. */
    function rotateSecret(filter: MailFilter) {
      return write(
        () =>
          api.call(rotateEndpointSecret, {
            params: { id: filter.id },
            body: { revision: filter.revision },
          }),
        ({ filter: saved, endpointSecret }) => {
          filters.value = filters.peek().map((row) => (row.id === saved.id ? saved : row));
          if (editing.peek()?.id === saved.id) editing.value = saved;
          showSecret(saved, endpointSecret);
        },
      );
    }

    /** Tries a failed endpoint call again from its first attempt. */
    function retryCall(filter: MailFilter, call: AutomationCall) {
      return write(
        () => api.call(retryAutomationCall, { params: { id: call.id } }),
        ({ call: queued }) => {
          filters.value = filters
            .peek()
            .map((row) =>
              row.id === filter.id
                ? { ...row, calls: row.calls.map((old) => (old.id === queued.id ? queued : old)) }
                : row,
            );
          notice.value = "Trying again.";
        },
      );
    }

    /** Switches a forwarding rule on or off, keeping everything else it holds. */
    function setForwardEnabled(rule: ForwardRule, enabled: boolean) {
      return write(
        () =>
          api.call(updateForwardRule, {
            params: { id: rule.id },
            body: {
              mailboxId: rule.mailboxId,
              destinationId: rule.destinationId,
              name: rule.name,
              enabled,
              conditions: rule.conditions,
              categoryId: rule.categoryId,
              invoiceCondition: rule.invoiceCondition,
              revision: rule.revision,
            },
          }),
        ({ rule: saved }) => {
          forwardRules.value = forwardRules
            .peek()
            .map((row) => (row.id === saved.id ? saved : row));
          notice.value = enabled ? "Automation turned on." : "Automation turned off.";
        },
      );
    }

    function removeForward(rule: ForwardRule) {
      return write(
        () =>
          api.call(removeForwardRule, {
            params: { id: rule.id },
            body: { revision: rule.revision },
          }),
        () => {
          forwardRules.value = forwardRules.peek().filter((row) => row.id !== rule.id);
          notice.value = "Automation removed. Copies already forwarded stay where they are.";
        },
      );
    }

    function remove(filter: MailFilter) {
      return write(
        () =>
          api.call(removeMailFilter, {
            params: { id: filter.id },
            body: { revision: filter.revision },
          }),
        () => {
          filters.value = filters.peek().filter((row) => row.id !== filter.id);
          if (editing.peek()?.id === filter.id) reset();
          notice.value = "Automation removed.";
        },
      );
    }

    /** Moves a filter one place up (-1) or down (1) and saves the whole order. */
    function move(filter: MailFilter, by: -1 | 1) {
      const ids = filters.peek().map((row) => row.id),
        at = ids.indexOf(filter.id),
        to = at + by;
      if (at < 0 || to < 0 || to >= ids.length) return Promise.resolve(false);
      [ids[at], ids[to]] = [ids[to]!, ids[at]!];
      return write(
        () => api.call(reorderMailFilters, { body: { ids } }),
        (result) => {
          filters.value = result.filters;
        },
      );
    }

    const categoryName = computed(() => {
      const names = new Map(categories.value.map((row) => [row.id, row.name]));
      return (id: string) => names.get(id);
    });

    return {
      filters,
      forwardRules,
      forwardDestinations,
      forwardMore,
      secret,
      canManage,
      categories,
      mailboxes,
      categoryName,
      status,
      busy,
      error,
      notice,
      errors,
      conflict,
      editing,
      fields: {
        name,
        mailboxId,
        from,
        fromMatch,
        recipientContains,
        subjectContains,
        bodyContains,
        hasAttachment,
        categoryId,
        trash,
        star,
        markRead,
        callEndpoint,
        endpointUrl,
      },
      load,
      loadLike,
      edit,
      reset,
      save,
      keepMine,
      takeSaved,
      setEnabled,
      rotateSecret,
      retryCall,
      setForwardEnabled,
      removeForward,
      dismissSecret() {
        secret.value = null;
      },
      remove,
      move,
    };
  },
);
export type MailFiltersModel = InstanceType<typeof MailFiltersModel>;

/** Where "Automate messages like this" opens: the editor, preset from that message. */
export function filterLikeHref(mailId: string) {
  return `/app/automations?like=${encodeURIComponent(mailId)}#automation-editor`;
}
