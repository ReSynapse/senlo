import assert from "node:assert/strict";
import { test } from "node:test";
import { signal } from "@preact/signals-core";
import { ApiError, type ApiClient } from "../../src/core/api/client.ts";
import type { Endpoint } from "../../src/core/api/endpoint.ts";
import {
  mailFilterConditionsSchema,
  mailFilterInput,
  mailFilterSchema,
  type MailFilter,
} from "../../src/core/contracts/mail-filters.ts";
import {
  ENDPOINT_TEXT_LIMIT,
  endpointRetryDelay,
  endpointText,
  endpointUrlProblem,
} from "../../src/core/automation-endpoint.ts";
import {
  describeAutomationCall,
  describeFilterActions,
  describeFilterConditions,
  mailFilterPlan,
  matchesMailFilter,
  type MailFilterFields,
} from "../../src/core/mail-filters.ts";
import { filterLikeHref, MailFiltersModel } from "../../src/core/models/mail-filters.ts";

const message: MailFilterFields = {
  from: "News@Shop.Example.test",
  fromName: "Shop Weekly",
  recipients: ["me@example.test", "team@example.test", "Boss <boss@example.test>"],
  subject: "50% off_ today",
  text: "Hello.\nUnsubscribe at any time.",
  hasAttachment: false,
};
const when = (conditions: Record<string, unknown>) =>
  matchesMailFilter(mailFilterConditionsSchema.parse(conditions), message);

test("conditions are literal, case-insensitive and all required", () => {
  assert.equal(when({}), false, "no condition matches nothing");
  assert.equal(when({ from: "shop.example" }), true);
  assert.equal(when({ from: "shop weekly" }), true, "contains also reads the display name");
  assert.equal(when({ from: "news@shop.example.test", fromMatch: "is" }), true);
  assert.equal(when({ from: "ews@shop.example.test", fromMatch: "is" }), false);
  assert.equal(when({ from: "shop.example.test", fromMatch: "is" }), true, "a bare domain");
  assert.equal(when({ from: "@SHOP.example.test", fromMatch: "is" }), true);
  assert.equal(when({ from: "example.test", fromMatch: "is" }), false, "subdomains differ");
  assert.equal(when({ from: "shop weekly", fromMatch: "is" }), false, "is never reads the name");
  assert.equal(when({ recipientContains: "BOSS@example" }), true);
  assert.equal(when({ recipientContains: "nobody@" }), false);
  assert.equal(when({ subjectContains: "50% OFF_" }), true);
  assert.equal(when({ subjectContains: "50_ off" }), false, "no wildcards");
  assert.equal(when({ bodyContains: "unsubscribe" }), true);
  assert.equal(when({ hasAttachment: true, from: "shop" }), false);
  assert.equal(when({ from: "shop", subjectContains: "invoice" }), false, "every condition");
  assert.equal(
    matchesMailFilter(mailFilterConditionsSchema.parse({ hasAttachment: true }), {
      ...message,
      hasAttachment: true,
    }),
    true,
  );
});

const saved = (id: string, conditions: Record<string, unknown>, actions: Record<string, unknown>) =>
  mailFilterSchema.parse({
    id,
    revision: 3,
    position: 1,
    createdAt: 1,
    mailboxId: null,
    name: id,
    enabled: true,
    conditions,
    actions,
  });

test("matching automations combine in order: first category, every action, one call each", () => {
  const filters = [
    saved("a", { from: "shop" }, { star: true }),
    saved(
      "b",
      { subjectContains: "off" },
      { categoryId: "updates", endpointUrl: "https://hooks.example.com/a" },
    ),
    saved("c", { bodyContains: "hello" }, { categoryId: "work", markRead: true }),
    saved("miss", { from: "bank" }, { trash: true }),
    { ...saved("off", { from: "shop" }, { trash: true }), enabled: false },
    saved("empty", { from: "shop" }, {}),
  ];
  assert.deepEqual(mailFilterPlan(filters, message), {
    filterId: "a",
    filters: [
      { id: "a", revision: 3 },
      { id: "b", revision: 3 },
      { id: "c", revision: 3 },
    ],
    categoryId: "updates",
    star: true,
    markRead: true,
    trash: false,
    endpoints: [{ id: "b", revision: 3, url: "https://hooks.example.com/a" }],
  });
  const trashed = mailFilterPlan(
    [...filters, saved("d", { from: "shop" }, { trash: true })],
    message,
  );
  assert.equal(trashed?.trash, true);
  assert.equal(mailFilterPlan([filters[3]!, filters[4]!, filters[5]!], message), null);
  // An old client's Archive is dropped: on its own it leaves nothing to do.
  const archived = saved("old", { from: "shop" }, { archive: true });
  assert.equal("archive" in archived.actions, false);
  assert.equal(mailFilterPlan([archived], message), null);
});

test("the contract refuses an automation with nothing to match, nothing to do or an unsafe endpoint", () => {
  const base = {
    id: "5b0b6a39-3f6b-4f9b-9a58-3c0f0f6a3a10",
    mailboxId: null,
    name: " Digest ",
    enabled: true,
    conditions: { from: "digest@example.test" },
    actions: { star: true },
  };
  const parsed = mailFilterInput.parse(base);
  assert.equal(parsed.name, "Digest");
  assert.equal(parsed.conditions.fromMatch, "contains");
  const issues = (value: unknown) =>
    mailFilterInput.safeParse(value).error?.issues.map((issue) => issue.message) ?? [];
  assert.deepEqual(issues({ ...base, conditions: { from: "  " } }), [
    "Add at least one condition.",
  ]);
  assert.deepEqual(issues({ ...base, actions: {} }), ["Choose at least one action."]);
  assert.deepEqual(issues({ ...base, actions: { archive: true } }), [
    "Choose at least one action.",
  ]);
  assert.equal(
    mailFilterInput.parse({ ...base, actions: { star: true, endpointUrl: "  " } }).actions
      .endpointUrl,
    null,
  );
  for (const [url, message] of [
    ["http://hooks.example.com/x", "The address must start with https://."],
    ["https://127.0.0.1/x", "Use a host name, not an IP address."],
    ["https://2130706433/x", "Use a host name, not an IP address."],
    ["https://[::1]/x", "Use a host name, not an IP address."],
    ["https://localhost/x", "Use a public host name."],
    ["https://printer.local/x", "Use a public host name."],
    ["https://api.internal/x", "Use a public host name."],
    ["https://intranet/x", "Use a public host name."],
    ["https://user:pw@hooks.example.com/x", "Leave the user name and password out of the address."],
    ["not a url", "Enter a full address, starting with https://."],
  ] as const)
    assert.deepEqual(issues({ ...base, actions: { endpointUrl: url } }), [message], url);
  assert.equal(
    endpointUrlProblem("https://hooks.example.net/x", ["example.net"]),
    "An automation can’t call ReSynapse Mail itself.",
  );
  assert.equal(endpointUrlProblem("https://example.net./x", ["example.net"]) !== null, true);
  // An empty label must not slip past the own-domain and local checks.
  for (const url of [
    "https://example.net../x",
    "https://localhost../x",
    "https://hooks..example.com/x",
  ])
    assert.equal(endpointUrlProblem(url, ["example.net"]), "Use a public host name.", url);
  assert.equal(endpointUrlProblem("https://notexample.net/x", ["example.net"]), null);
  assert.equal(endpointUrlProblem("https://hooks.example.com:8443/in?token=x"), null);
});

test("endpoint text is cut at the documented limit, never inside a character", () => {
  assert.deepEqual(endpointText("short"), { text: "short", truncated: false });
  const long = endpointText("a".repeat(ENDPOINT_TEXT_LIMIT - 1) + "😀" + "b");
  assert.equal(long.truncated, true);
  assert.equal(long.text.length, ENDPOINT_TEXT_LIMIT - 1, "the split emoji is left out");
  assert.equal(endpointRetryDelay(1), 30);
  assert.equal(endpointRetryDelay(4), 3600);
  assert.equal(endpointRetryDelay(9), 3600);
});

test("a call reads as one calm line", () => {
  const call = {
    id: "c",
    mailId: "m",
    attempts: 1,
    responseStatus: null,
    error: null,
    nextAttemptAt: 0,
    createdAt: 0,
    updatedAt: 0,
  };
  assert.equal(
    describeAutomationCall({ ...call, state: "delivered", responseStatus: 204 }),
    "Delivered",
  );
  assert.equal(
    describeAutomationCall({ ...call, state: "pending", attempts: 0 }),
    "Waiting to call",
  );
  assert.equal(
    describeAutomationCall({ ...call, state: "pending", responseStatus: 503, error: "status" }),
    "Not delivered yet (HTTP 503): it answered with an error. Trying again soon.",
  );
  assert.equal(
    describeAutomationCall({ ...call, state: "failed", error: "redirect", responseStatus: 302 }),
    "Failed (HTTP 302): it answered with a redirect, which isn’t followed",
  );
  assert.equal(
    describeAutomationCall({ ...call, state: "cancelled", error: "automation_changed" }),
    "Skipped: the automation changed first",
  );
});

test("rows describe a filter in words", () => {
  const filter = saved(
    "a",
    { from: "x@example.test", fromMatch: "is", subjectContains: "report", hasAttachment: true },
    {
      categoryId: "c1",
      trash: true,
      markRead: true,
      endpointUrl: "https://hooks.example.com/x?t=1",
    },
  );
  assert.equal(
    describeFilterConditions(filter.conditions),
    "From is x@example.test · Subject contains report · Has an attachment",
  );
  const names = new Map([["c1", "Invoices"]]);
  assert.equal(
    describeFilterActions(filter.actions, (id) => names.get(id)),
    "File under Invoices · Move to Trash · Mark as read · Call hooks.example.com",
  );
  assert.equal(
    describeFilterActions(filter.actions, () => undefined),
    "File under a category · Move to Trash · Mark as read · Call hooks.example.com",
  );
  assert.equal(filterLikeHref("m 1"), "/app/automations?like=m%201#automation-editor");
});

type Call = { method: string; path: string; params?: { id: string }; body?: unknown };
/** A fake server holding filters in memory; `fail` rejects the next write once. */
function server(initial: MailFilter[] = [], canManage = true) {
  const state = {
    filters: initial,
    calls: [] as Call[],
    /** Rejects the next write once, before it changes anything. */
    fail: null as ApiError | Error | null,
    /** The next write is applied, but its reply is lost. */
    loseReply: false,
    /** List reads fail while set. */
    offline: false,
    forwardRules: [] as unknown[],
  };
  const reply = <T>(value: T): T => {
    if (!state.loseReply) return value;
    state.loseReply = false;
    throw new Error("reply lost");
  };
  const api = {
    async call(endpoint: Endpoint, input?: { params?: { id: string }; body?: unknown }) {
      const { method, path } = endpoint;
      state.calls.push({ method, path, params: input?.params, body: input?.body });
      if (path === "/api/categories") return { categories: [{ id: "c1", name: "Updates" }] };
      if (path === "/api/mailboxes")
        return { mailboxes: [{ id: "box", address: "me@example.test", name: "Me" }] };
      if (path === "/api/mail/:id")
        return { message: { from: "digest@example.test", subject: "Weekly digest" } };
      if (path === "/api/mail-forwarding/rules")
        return { rules: state.forwardRules, nextCursor: null };
      if (path === "/api/mail-forwarding/destinations")
        return { destinations: [{ id: "dest", address: "books@example.test" }], nextCursor: null };
      if (method === "GET") {
        if (state.offline) throw new Error("offline");
        return { filters: state.filters, canManage };
      }
      if (state.fail) {
        const error = state.fail;
        state.fail = null;
        throw error;
      }
      if (path === "/api/mail-filters") {
        const body = input!.body as MailFilter;
        const existing = state.filters.find((row) => row.id === body.id);
        // As the server: an exact retry returns the saved filter, other content conflicts.
        if (existing) {
          const same = (row: MailFilter) =>
            JSON.stringify([row.name, row.mailboxId, row.conditions, row.actions]);
          if (same(existing) !== same(mailFilterSchema.parse({ ...existing, ...body })))
            throw new ApiError(409, "conflict", "Filters changed. Refresh before trying again.");
          return reply({ filter: existing });
        }
        const filter = mailFilterSchema.parse({
          ...body,
          revision: 0,
          position: state.filters.length + 1,
          createdAt: 1,
        });
        state.filters = [...state.filters, filter];
        return reply(
          filter.actions.endpointUrl
            ? { filter, endpointSecret: "whsec_" + "a".repeat(64) }
            : { filter },
        );
      }
      if (path === "/api/mail-filters/order") {
        const { ids } = input!.body as { ids: string[] };
        state.filters = ids.map((id, at) => ({
          ...state.filters.find((row) => row.id === id)!,
          position: at + 1,
        }));
        return { filters: state.filters };
      }
      const id = input!.params!.id;
      if (path === "/api/mail-filters/:id/remove") {
        state.filters = state.filters.filter((row) => row.id !== id);
        return { removed: true };
      }
      const body = input!.body as MailFilter;
      const current = state.filters.find((row) => row.id === id);
      if (!current) throw new ApiError(404, "not_found", "Filter not found.");
      if (current.revision !== body.revision)
        throw new ApiError(409, "conflict", "Filters changed. Refresh before trying again.");
      const filter = mailFilterSchema.parse({ ...current, ...body, revision: body.revision + 1 });
      state.filters = state.filters.map((row) => (row.id === id ? filter : row));
      // As the server: an endpoint that gains an address gets a secret, shown once.
      return filter.actions.endpointUrl && !current.actions.endpointUrl
        ? { filter, endpointSecret: `whsec_${"b".repeat(64)}` }
        : { filter };
    },
  } as unknown as ApiClient;
  return { api, state };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("the model saves, retries a create under one ID, toggles, reorders and removes", async () => {
  const { api, state } = server();
  let ids = 0;
  const model = new MailFiltersModel(api, signal("user:org"), () => `id-${++ids}`.padEnd(4));
  await settle();
  assert.equal(model.status.value, "ready");
  assert.equal(model.canManage.value, true);
  assert.equal(model.categoryName.value("c1"), "Updates");

  // Nothing is sent until the filter has a name, a condition and an action.
  assert.equal(await model.save(), false);
  assert.deepEqual(model.errors.value, {
    name: "Name this automation.",
    conditions: "Add at least one condition.",
    actions: "Choose at least one action.",
  });
  assert.equal(
    state.calls.some((call) => call.method !== "GET"),
    false,
  );

  const uuid = "5b0b6a39-3f6b-4f9b-9a58-3c0f0f6a3a10";
  const retried = new MailFiltersModel(api, signal("user:org"), () => uuid);
  await settle();
  retried.fields.name.value = "Digest";
  retried.fields.from.value = "digest@example.test";
  retried.fields.star.value = true;
  retried.fields.categoryId.value = "c1";
  state.fail = new Error("offline");
  assert.equal(await retried.save(), false);
  assert.equal(retried.error.value, "Something went wrong. Try again.");
  assert.equal(retried.fields.name.value, "Digest", "the editor keeps what was typed");
  assert.equal(await retried.save(), true);
  const creates = state.calls.filter(
    (call) => call.method === "POST" && call.path === "/api/mail-filters",
  );
  assert.deepEqual(
    creates.map((call) => (call.body as { id: string }).id),
    [uuid, uuid],
  );
  assert.equal(retried.notice.value, "Automation added. It acts on new mail.");
  assert.equal(retried.fields.name.value, "");
  assert.deepEqual(retried.filters.value[0]?.actions, {
    categoryId: "c1",
    star: true,
    markRead: false,
    trash: false,
    endpointUrl: null,
  });
  assert.equal(retried.secret.value, null, "no endpoint, no secret");

  const [first] = retried.filters.value;
  assert.ok(first);
  assert.equal(await retried.setEnabled(first, false), true);
  assert.equal(retried.filters.value[0]?.enabled, false);
  assert.equal(retried.filters.value[0]?.revision, 1);

  // Editing loads the saved filter and saves it under its revision.
  retried.edit(retried.filters.value[0]!);
  assert.equal(retried.fields.star.value, true);
  retried.fields.trash.value = true;
  retried.fields.callEndpoint.value = true;
  assert.equal(await retried.save(), false, "calling needs an address");
  assert.equal(retried.errors.value.endpointUrl, "Enter the address to call.");
  retried.fields.endpointUrl.value = "http://hooks.example.com/in";
  assert.equal(await retried.save(), false);
  assert.equal(retried.errors.value.endpointUrl, "The address must start with https://.");
  retried.fields.endpointUrl.value = " https://hooks.example.com/in ";
  assert.equal(await retried.save(), true);
  assert.equal(retried.filters.value[0]?.actions.trash, true);
  assert.equal(retried.filters.value[0]?.actions.endpointUrl, "https://hooks.example.com/in");
  assert.deepEqual(retried.secret.value, {
    filterId: retried.filters.value[0]?.id,
    name: "Digest",
    value: `whsec_${"b".repeat(64)}`,
  });
  retried.dismissSecret();
  assert.equal(retried.secret.value, null);
  assert.equal(retried.filters.value[0]?.enabled, false, "an edit keeps the switch");
  assert.equal(retried.filters.value[0]?.revision, 2);

  state.filters = [...state.filters, { ...state.filters[0]!, id: "second", name: "Second" }];
  await retried.load();
  assert.equal(await retried.move(retried.filters.value[0]!, 1), true);
  assert.deepEqual(
    retried.filters.value.map((row) => row.name),
    ["Second", "Digest"],
  );
  assert.equal(await retried.move(retried.filters.value[0]!, -1), false, "already first");

  assert.equal(await retried.remove(retried.filters.value[0]!), true);
  assert.deepEqual(
    retried.filters.value.map((row) => row.name),
    ["Digest"],
  );
});

test("a conflict reloads the saved list; members read without writing; a message presets the editor", async () => {
  const filter = saved("a", { from: "x" }, { star: true });
  const { api, state } = server([filter]);
  const context = signal<string | null>("user:org");
  const model = new MailFiltersModel(api, context, () => "unused");
  await settle();
  state.filters = [{ ...filter, name: "Renamed elsewhere", revision: 4 }];
  state.fail = new ApiError(409, "conflict", "Filters changed. Refresh before trying again.");
  assert.equal(await model.remove(filter), false);
  assert.equal(model.error.value, "Filters changed. Refresh before trying again.");
  await settle();
  assert.equal(model.filters.value[0]?.name, "Renamed elsewhere");

  await model.loadLike("mail-1");
  assert.equal(model.fields.from.value, "digest@example.test");
  assert.equal(model.fields.fromMatch.value, "is");
  assert.equal(model.fields.subjectContains.value, "Weekly digest");

  // Leaving the workspace clears everything, including the editor.
  context.value = null;
  assert.deepEqual(model.filters.value, []);
  assert.equal(model.fields.from.value, "");
  assert.equal(model.status.value, "idle");

  const reader = server([filter], false);
  const member = new MailFiltersModel(reader.api, signal("member:org"), () => "unused");
  await settle();
  assert.equal(member.canManage.value, false);
  assert.equal(member.filters.value.length, 1);
  assert.equal(await member.remove(filter), false);
  assert.equal(
    reader.state.calls.some((call) => call.method !== "GET"),
    false,
  );
});

test("a filter changed or removed elsewhere keeps the edits until the person chooses", async () => {
  const filter = saved("a", { from: "x@example.test" }, { star: true });
  const { api, state } = server([filter]);
  const model = new MailFiltersModel(api, signal("user:org"), () => "unused");
  await settle();
  const elsewhere = (name: string) => {
    const current = state.filters[0]!;
    state.filters = [{ ...current, name, enabled: false, revision: current.revision + 1 }];
  };

  // Another admin renames and switches it off while this editor is open.
  model.edit(model.filters.value[0]!);
  model.fields.subjectContains.value = "mine";
  elsewhere("Theirs");
  assert.equal(await model.save(), false);
  assert.deepEqual(model.conflict.value, { kind: "changed", saved: state.filters[0] });
  assert.equal(model.error.value, null, "the choice explains it");
  assert.equal(model.fields.subjectContains.value, "mine", "the edits are still here");
  assert.equal(model.fields.name.value, "a");
  // Saving again does nothing until a side is chosen.
  const writes = () => state.calls.filter((call) => call.method !== "GET").length;
  const before = writes();
  assert.equal(await model.save(), false);
  assert.equal(writes(), before);

  // Keep mine: the edits are saved over the new revision; their switch stays.
  assert.equal(await model.keepMine(), true);
  assert.equal(model.conflict.value, null);
  assert.equal(state.filters[0]?.name, "a");
  assert.equal(state.filters[0]?.conditions.subjectContains, "mine");
  assert.equal(state.filters[0]?.enabled, false);
  assert.equal(state.filters[0]?.revision, filter.revision + 2);
  assert.equal(model.editing.value, null);

  // Take theirs: the editor shows the saved filter and the next save works.
  model.edit(model.filters.value[0]!);
  model.fields.subjectContains.value = "discarded";
  elsewhere("Theirs again");
  assert.equal(await model.save(), false);
  model.takeSaved();
  assert.equal(model.conflict.value, null);
  assert.equal(model.fields.name.value, "Theirs again");
  assert.equal(model.fields.subjectContains.value, "mine");
  model.fields.name.value = "Agreed";
  assert.equal(await model.save(), true);
  assert.equal(state.filters[0]?.name, "Agreed");

  // Removed elsewhere: add it again as a new filter, or discard the edits.
  model.edit(model.filters.value[0]!);
  model.fields.name.value = "Still wanted";
  state.filters = [];
  assert.equal(await model.save(), false);
  assert.deepEqual(model.conflict.value, { kind: "removed" });
  assert.equal(model.fields.name.value, "Still wanted");
  model.takeSaved();
  assert.equal(model.fields.name.value, "");
  assert.equal(model.editing.value, null);

  const again = server([filter]);
  const uuid = "9d3b6a39-3f6b-4f9b-9a58-3c0f0f6a3a11";
  const second = new MailFiltersModel(again.api, signal("user:org"), () => uuid);
  await settle();
  second.edit(second.filters.value[0]!);
  second.fields.name.value = "Recreated";
  again.state.filters = [];
  assert.equal(await second.save(), false);
  assert.equal(await second.keepMine(), true);
  assert.deepEqual(
    again.state.filters.map((row) => [row.id, row.name, row.revision]),
    [[uuid, "Recreated", 0]],
  );
});

test("a create whose reply was lost is settled before another filter is made", async () => {
  const ids = [
    "11111111-1111-4111-8111-111111111111",
    "22222222-2222-4222-8222-222222222222",
    "33333333-3333-4333-8333-333333333333",
    "44444444-4444-4444-8444-444444444444",
  ];
  const fill = (model: InstanceType<typeof MailFiltersModel>, name: string) => {
    model.fields.name.value = name;
    model.fields.from.value = "digest@example.test";
    model.fields.star.value = true;
  };
  const creates = (state: { calls: Call[] }) =>
    state.calls
      .filter((call) => call.method === "POST" && call.path === "/api/mail-filters")
      .map((call) => (call.body as { id: string }).id);

  // The save went through; only the reply was lost. The list settles it at once.
  {
    const { api, state } = server();
    let next = 0;
    const model = new MailFiltersModel(api, signal("user:org"), () => ids[next++]!);
    await settle();
    fill(model, "Digest");
    state.loseReply = true;
    assert.equal(await model.save(), false);
    assert.equal(model.notice.value, "Automation added. It acts on new mail.");
    assert.equal(model.error.value, null);
    assert.equal(model.fields.name.value, "");
    assert.deepEqual(
      model.filters.value.map((row) => row.name),
      ["Digest"],
    );
    assert.deepEqual(creates(state), [ids[0]]);
  }

  // Reply lost and the list unreachable: an exact retry reuses the ID and recovers.
  {
    const { api, state } = server();
    let next = 0;
    const model = new MailFiltersModel(api, signal("user:org"), () => ids[next++]!);
    await settle();
    fill(model, "Digest");
    state.loseReply = true;
    state.offline = true;
    assert.equal(await model.save(), false);
    assert.equal(model.fields.name.value, "Digest");
    state.offline = false;
    assert.equal(await model.save(), true);
    assert.deepEqual(creates(state), [ids[0], ids[0]]);
    assert.equal(state.filters.length, 1);
  }

  // Reply lost, then the person edits and resubmits: the first outcome is
  // checked first. It was saved, so the edits change that filter.
  {
    const { api, state } = server();
    let next = 0;
    const model = new MailFiltersModel(api, signal("user:org"), () => ids[next++]!);
    await settle();
    fill(model, "Digest");
    state.loseReply = true;
    state.offline = true;
    assert.equal(await model.save(), false);
    model.fields.name.value = "Digest, edited";
    // While the outcome cannot be checked, nothing new is created.
    assert.equal(await model.save(), false);
    assert.match(model.error.value ?? "", /earlier save went through/);
    assert.deepEqual(creates(state), [ids[0]]);
    state.offline = false;
    assert.equal(await model.save(), true);
    assert.deepEqual(creates(state), [ids[0]], "no second filter");
    assert.deepEqual(
      state.filters.map((row) => [row.id, row.name, row.revision]),
      [[ids[0], "Digest, edited", 1]],
    );
    assert.equal(model.fields.name.value, "");
  }

  // The first request never arrived: the edited resubmit gets a fresh ID.
  {
    const { api, state } = server();
    let next = 0;
    const model = new MailFiltersModel(api, signal("user:org"), () => ids[next++]!);
    await settle();
    fill(model, "Digest");
    state.fail = new Error("offline");
    assert.equal(await model.save(), false);
    model.fields.name.value = "Digest, edited";
    assert.equal(await model.save(), true);
    assert.deepEqual(creates(state), [ids[0], ids[1]]);
    assert.deepEqual(
      state.filters.map((row) => [row.id, row.name]),
      [[ids[1], "Digest, edited"]],
    );
  }

  // A refusal is a known outcome, and Cancel forgets the pending create.
  {
    const { api, state } = server();
    let next = 0;
    const model = new MailFiltersModel(api, signal("user:org"), () => ids[next++]!);
    await settle();
    fill(model, "Digest");
    state.fail = new ApiError(429, "rate_limited", "Too many requests.");
    assert.equal(await model.save(), false);
    assert.equal(model.error.value, "Too many requests.");
    assert.equal(await model.save(), true);
    assert.deepEqual(creates(state), [ids[0], ids[1]]);
    fill(model, "Second");
    state.fail = new Error("offline");
    assert.equal(await model.save(), false);
    model.reset();
    assert.equal(model.fields.name.value, "");
    fill(model, "Third");
    assert.equal(await model.save(), true);
    assert.deepEqual(creates(state), ids);
    assert.deepEqual(
      state.filters.map((row) => row.name),
      ["Digest", "Third"],
    );
  }
});
