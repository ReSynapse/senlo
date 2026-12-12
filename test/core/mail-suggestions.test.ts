import assert from "node:assert/strict";
import { test } from "node:test";
import { signal } from "@preact/signals-core";
import { mailSchema, type Mail } from "../../src/core/contracts/mail.ts";
import type { MailNextStepsReceipt } from "../../src/core/contracts/mail-next-steps.ts";
import { archiveSha256 } from "../../src/core/archive-hash.ts";
import {
  mailSuggestions,
  suggestionSourceText,
  type SuggestionCapabilities,
} from "../../src/core/mail-suggestions.ts";
import {
  MailSuggestionsModel,
  type MailSuggestionsContext,
} from "../../src/core/models/mail-suggestions.ts";
import { createApiClient } from "../../src/core/api/client.ts";
import { detailsBody } from "../support/mail-details.ts";
import { capturedNextSteps } from "../support/mail-next-steps.ts";
import { decodeNextStepsResponse } from "../../src/worker/mail-next-steps-provider.ts";
import { CalendarModel, EventFormModel } from "../../src/core/models/calendar.ts";
const source = mailSchema.parse({
  id: "source",
  mailboxId: "box",
  from: "sender@example.test",
  to: "owner@example.test",
  senderName: "Sender",
  subject: "Proposal",
  text: detailsBody,
  folder: "inbox",
  originFolder: "inbox",
  unread: false,
  starred: false,
  categoryId: null,
  confidence: null,
  classificationModel: null,
  receivedAt: "2026-10-28T10:00:00.000Z",
  replyToId: null,
  isDemo: false,
  deliveryState: "idle",
});
const policy: SuggestionCapabilities = { task: true, taskDueDate: true, calendar: true };
function ready(
  mail: Mail = source,
  mode: "ready" | "missing" | "low" = "ready",
): MailNextStepsReceipt {
  const text = suggestionSourceText(mail),
    result = decodeNextStepsResponse(
      {
        mailId: mail.id,
        contentSha256: archiveSha256(new TextEncoder().encode(text)),
        sourceSha256: null,
        schemaRevision: "mail-next-steps-v1",
        adapterRevision: "clairic-next-steps-v1",
        model: "@cf/cloudflare/clairic",
        referenceDate: "2026-10-28",
      },
      { text, complete: true },
      capturedNextSteps(
        text,
        {
          task: "Task: Review contract",
          event: "Meeting: 2026-11-03T10:00:00+01:00 to 2026-11-03T11:00:00+01:00",
          primary: "Meeting: 2026-11-03T10:00:00+01:00 to 2026-11-03T11:00:00+01:00",
        },
        mode,
      ),
    );
  assert.equal(result.state, "ready");
  if (result.state !== "ready") throw Error("fixture");
  return {
    mailId: mail.id,
    extractionId: "extraction",
    revision: 1,
    state: "ready",
    reason: null,
    evidence: result.evidence,
    nextAttemptAt: null,
    reviewRequired: true,
  };
}
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
function setup(fetch?: (url: string, init?: RequestInit) => Promise<Response>) {
  const context = signal<MailSuggestionsContext | null>({
      key: "owner:workspace:source",
      mailId: source.id,
      source,
    }),
    capabilities = signal(policy),
    requests: { url: string; method: string }[] = [];
  const api = createApiClient({
    baseUrl: "https://app.test",
    fetch: async (url, init) => {
      requests.push({ url: String(url), method: init?.method ?? "GET" });
      return fetch ? fetch(String(url), init) : Response.json({ facts: ready() });
    },
  });
  const model = new MailSuggestionsModel(api, context, capabilities);
  return { model, context, capabilities, requests, api };
}
test("source-quoted intent prioritizes a meeting and never infers people or project IDs", () => {
  const proposals = mailSuggestions(source, ready(), policy);
  assert.deepEqual(
    proposals.map((row) => row.id),
    ["event", "task"],
  );
  const event = proposals[0]!;
  assert.equal(event.id, "event");
  assert.deepEqual(event.values, {
    title: "Review contract",
    start: "2026-11-03T09:00:00.000Z",
    end: "2026-11-03T10:00:00.000Z",
    timezone: "Europe/Brussels",
    location: "Brussels",
  });
  assert.ok(event.quotes.includes("2026-11-03T10:00:00+01:00"));
  const task = proposals[1]!;
  assert.deepEqual(task.values, {
    title: "Review contract",
    notes: "Project reference: RES-42",
    dueDate: "2026-11-02",
  });
  const notes = mailSuggestions(source, ready(), {
    ...policy,
    calendar: false,
    taskDueDate: false,
  })[0]!;
  assert.equal(notes.id, "task");
  if (notes.id !== "task") throw Error("task");
  assert.equal(notes.values.dueDate, null);
  assert.match((notes.values as { notes: string }).notes, /Due date: 2026-11-02/);
  assert.deepEqual(
    mailSuggestions(source, ready(), { task: false, taskDueDate: false, calendar: false }),
    [],
  );
});
test("unknown, weak, wrong-source, edited, incomplete and invalid-interval facts never produce actionable suggestions", () => {
  for (const receipt of [
    null,
    { ...ready(), state: "processing" as const },
    ready(source, "low"),
    { ...ready(), state: "unknown" as const, reason: "missing_value" as const, evidence: null },
    { ...ready(), mailId: "foreign" },
  ])
    assert.deepEqual(mailSuggestions(source, receipt, policy), []);
  for (const mail of [
    { ...source, text: source.text + "changed" },
    { ...source, contentTruncated: true },
    { ...source, isDemo: true },
    { ...source, originFolder: "drafts" as const },
    { ...source, receivedAt: "invalid" },
    { ...source, text: "x".repeat(16385) },
  ])
    assert.deepEqual(mailSuggestions(mail, ready(), policy), []);
  const receipt = ready();
  receipt.evidence!.facts.endsAt!.value = "2026-11-03T08:00:00Z";
  assert.deepEqual(mailSuggestions(source, receipt, { ...policy, task: false }), []);
});
test("initial selection reads saved evidence only; review revalidates and hands off one draft without a write", async () => {
  const s = setup();
  await tick();
  assert.equal(s.model.suggestions.value.length, 2);
  let draft: unknown;
  assert.equal(
    await s.model.review("event", (proposal) => {
      draft = proposal.values;
      return true;
    }),
    true,
  );
  assert.ok(draft);
  assert.equal(s.requests.length, 2);
  assert.ok(s.requests.every((row) => row.method === "GET"));
  s.model[Symbol.dispose]();
});
test("same-source refreshes preserve proposals and an in-flight review without silently retrying", async () => {
  let hold = false;
  const pending: ((response: Response) => void)[] = [];
  const s = setup(async () =>
    hold ? new Promise((resolve) => pending.push(resolve)) : Response.json({ facts: ready() }),
  );
  await tick();
  const count = s.requests.length;
  s.context.value = { ...s.context.value!, source: { ...source } };
  s.capabilities.value = { ...policy };
  await tick();
  assert.equal(s.requests.length, count);
  assert.equal(s.model.suggestions.value.length, 2);
  hold = true;
  let opened = false;
  const reviewing = s.model.review("event", () => {
    opened = true;
    return true;
  });
  await tick();
  s.context.value = { ...s.context.value!, source: { ...source } };
  s.capabilities.value = { ...policy };
  await tick();
  assert.equal(pending.length, 1);
  pending[0]!(Response.json({ facts: ready() }));
  assert.equal(await reviewing, true);
  assert.equal(opened, true);
  s.model[Symbol.dispose]();
});
test("changed evidence, departed source, policy toggles and disposal fence late draft handoffs", async () => {
  let revision = 1,
    held: ((r: Response) => void)[] = [],
    hold = false;
  const s = setup(async () =>
    hold
      ? new Promise((resolve) => held.push(resolve))
      : Response.json({ facts: { ...ready(), revision } }),
  );
  await tick();
  revision = 2;
  let opened = 0;
  assert.equal(
    await s.model.review("event", () => {
      opened++;
      return true;
    }),
    false,
  );
  assert.equal(opened, 0);
  assert.match(s.model.error.value!, /facts changed/);
  hold = true;
  const pending = s.model.review("event", () => {
    opened++;
    return true;
  });
  await tick();
  s.capabilities.value = { ...policy, calendar: false };
  s.capabilities.value = policy;
  for (const resolve of held.splice(0))
    resolve(Response.json({ facts: { ...ready(), revision: 2 } }));
  await pending;
  assert.equal(opened, 0);
  // A late list read after disposal must also leave no live nested model request.
  s.model[Symbol.dispose]();
});
test("an interrupted analysis requires a read check before any resume", async () => {
  let posts = 0;
  const missing = {
    ...ready(),
    state: "unknown" as const,
    reason: "missing_evidence" as const,
    evidence: null,
    extractionId: null,
    revision: null,
  };
  const s = setup(async (_url, init) => {
    if (init?.method === "POST") {
      posts++;
      throw Error("lost");
    }
    return Response.json({ facts: missing });
  });
  await tick();
  await s.model.facts.load();
  assert.equal(posts, 1);
  await s.model.facts.load();
  assert.equal(posts, 1);
  assert.equal(s.model.facts.unconfirmed.value, true);
  assert.equal(s.model.suggestions.value.length, 0);
  await s.model.facts.check();
  await s.model.facts.load();
  assert.equal(posts, 2);
  s.model[Symbol.dispose]();
});
test("event suggestions initialize only new review forms with exact instants and no inferred attendees", () => {
  const s = setup(),
    proposal = mailSuggestions(source, ready(), policy)[0]!;
  if (proposal.id !== "event") throw Error("event");
  const calendar = new CalendarModel(s.api, "UTC"),
    form = new EventFormModel(
      calendar,
      null,
      { ...source, suggestedEvent: proposal.values },
      "UTC",
      "2026-10-28T00:00:00Z",
    );
  assert.equal(form.title.value, "Review contract");
  assert.equal(form.start.value, "2026-11-03T10:00");
  assert.equal(form.timezone.value, "Europe/Brussels");
  assert.equal(form.attendees.value, "");
  assert.equal(form.creationId.value, null);
  form.title.value = "My edit";
  assert.equal(form.title.value, "My edit");
  form[Symbol.dispose]();
  calendar[Symbol.dispose]();
  s.model[Symbol.dispose]();
});

test("source departure and model disposal abort reads and prevent late review callbacks", async () => {
  for (const leave of ["source", "dispose"] as const) {
    let hold = false;
    const pendingReads: { resolve: (response: Response) => void; signal: AbortSignal | null }[] =
      [];
    const s = setup(async (_url, init) =>
      hold
        ? new Promise((resolve) => pendingReads.push({ resolve, signal: init?.signal ?? null }))
        : Response.json({ facts: ready() }),
    );
    await tick();
    hold = true;
    let opened = false;
    const review = s.model.review("event", () => {
      opened = true;
      return true;
    });
    await tick();
    assert.equal(pendingReads.length, 1);
    if (leave === "source") s.context.value = null;
    else s.model[Symbol.dispose]();
    assert.equal(pendingReads[0]!.signal?.aborted, true);
    pendingReads[0]!.resolve(Response.json({ facts: ready() }));
    assert.equal(await review, false);
    assert.equal(opened, false);
    if (leave === "source") s.model[Symbol.dispose]();
  }
  const pendingReads: { resolve: (response: Response) => void; signal: AbortSignal | null }[] = [];
  const s = setup(
    async (_url, init) =>
      new Promise((resolve) => pendingReads.push({ resolve, signal: init?.signal ?? null })),
  );
  await tick();
  assert.equal(pendingReads.length, 1);
  s.model[Symbol.dispose]();
  assert.equal(pendingReads[0]!.signal?.aborted, true);
  pendingReads[0]!.resolve(Response.json({ facts: ready() }));
  await tick();
  assert.equal(s.model.facts.receipt.value, null);
});
