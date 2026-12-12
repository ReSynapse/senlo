import assert from "node:assert/strict";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { journalEntries } from "../support/erasure-journal.ts";
import { finishFixtureSetup } from "../support/fixture-setup.ts";
import { createDb } from "../../src/worker/db/client.ts";
import {
  category,
  mail,
  mailbox,
  mailFilter,
  member,
  session,
  user,
} from "../../src/worker/db/schema/index.ts";
import {
  listMailFilters,
  MAX_MAIL_FILTERS,
  mailFilterSchema,
  type MailFilter,
} from "../../src/core/contracts/mail-filters.ts";
import { receiveInbound } from "../../src/worker/inbound.ts";
import { consumeDeadMailJobs, consumeMailJobs } from "../../src/worker/mail-jobs.ts";
import { categoriseIncoming } from "../../src/worker/mail-spam-filter.ts";
import { setSpamVerdict } from "../../src/worker/mail-spam.ts";
import { replayStatements } from "../../src/worker/restore-replay.ts";
import type { AppBindings } from "../../src/worker/env.ts";
import { createLogger, type LogFields } from "../../src/worker/observability/log.ts";

const encoder = new TextEncoder();
// Cloudflare's receiving hop with its Authentication-Results above it (ADR 0165).
const VERIFIED = [
  "Authentication-Results: mx.cloudflare.net; spf=pass smtp.mailfrom=remote.example.test; dkim=pass header.d=remote.example.test; dmarc=pass header.from=remote.example.test",
  "Received: from mail.remote.example.test (mail.remote.example.test [192.0.2.10]) by mx.cloudflare.net (Postfix) with ESMTPS id 4Xyz; Sat, 31 Oct 2026 10:00:00 +0000",
];

type Reply = { spam?: number; category?: string };
type Draft = {
  mailboxId?: string | null;
  name?: string;
  enabled?: boolean;
  conditions?: Record<string, unknown>;
  actions?: Record<string, unknown>;
};

async function setup() {
  const t = await createTestApp();
  return finishFixtureSetup(t, async () => {
    const owner = await t.signUp("filters-owner@example.test");
    const { mailboxes } = (await (
      await t.request("/api/mailboxes", { cookie: owner.cookie })
    ).json()) as { mailboxes: { id: string }[] };
    const db = createDb(t.env.DB),
      [box] = await db.select().from(mailbox).where(eq(mailbox.id, mailboxes[0]!.id));
    assert.ok(box);
    const orgId = box.organizationId;
    const [membership] = await db.select().from(member).where(eq(member.organizationId, orgId));
    assert.ok(membership);
    const categories = await db.select().from(category).where(eq(category.organizationId, orgId));
    const named = (name: string) => {
      const row = categories.find((entry) => entry.name === name);
      assert.ok(row);
      return row;
    };
    const logs: LogFields[] = [];
    const log = createLogger({}, { sink: (_, record) => logs.push(record) });
    let calls = 0,
      reply: Reply = {},
      duringInference: () => Promise<void> = async () => {};
    const ai = {
      async run() {
        calls++;
        await duringInference();
        const spam = reply.spam ?? 0.01;
        return {
          answers: {
            ...(reply.category
              ? {
                  category: { choice: reply.category, probabilities: { [reply.category]: 0.95 } },
                }
              : {}),
            spam: {
              choice: spam >= 0.5 ? "spam" : "not_spam",
              probabilities: spam >= 0.5 ? { spam } : { not_spam: 1 - spam },
            },
          },
        };
      },
    } as unknown as NonNullable<AppBindings["AI"]>;
    async function deliver(
      options: {
        from?: string;
        name?: string;
        subject?: string;
        body?: string;
        cc?: string;
        headers?: string[];
        attachment?: boolean;
        to?: string;
      } = {},
    ) {
      const from = options.from ?? "digest@remote.example.test",
        to = options.to ?? box!.address;
      const head = [
        ...(options.headers ?? []),
        `From: ${options.name ?? "Remote"} <${from}>`,
        `To: ${to}`,
        ...(options.cc ? [`Cc: ${options.cc}`] : []),
        `Subject: ${options.subject ?? "Weekly digest"}`,
        `Message-ID: <${crypto.randomUUID()}@remote.example.test>`,
      ];
      const text = options.body ?? "Synthetic body for filter tests.";
      const lines = options.attachment
        ? [
            ...head,
            'Content-Type: multipart/mixed; boundary="b1"',
            "",
            "--b1",
            "Content-Type: text/plain; charset=utf-8",
            "",
            text,
            "--b1",
            'Content-Type: text/plain; name="notes.txt"',
            'Content-Disposition: attachment; filename="notes.txt"',
            "",
            "Synthetic attached notes.",
            "--b1--",
            "",
          ]
        : [...head, "Content-Type: text/plain; charset=utf-8", "", text, ""];
      const bytes = encoder.encode(lines.join("\r\n"));
      const pending: Promise<unknown>[] = [];
      const receipt = await receiveInbound(
        {
          from,
          to,
          rawSize: bytes.length,
          raw: new ReadableStream({
            start(controller) {
              controller.enqueue(bytes);
              controller.close();
            },
          }),
          headers: new Headers(),
          setReject(reason) {
            throw new Error(`Unexpected rejection: ${reason}`);
          },
          forward: async () => ({ messageId: "not-used" }),
          reply: async () => ({ messageId: "not-used" }),
        },
        t.env,
        { waitUntil: (promise) => void pending.push(promise) },
        { dispatchForwarding: false, log },
      );
      await Promise.all(pending);
      assert.ok(receipt);
      const [row] = await db.select().from(mail).where(eq(mail.id, receipt.mailId)).limit(1);
      assert.ok(row);
      return row;
    }
    const post = (path: string, body: unknown, cookie = owner.cookie, method = "POST") =>
      t.request(path, { method, cookie, body: JSON.stringify(body) });
    const draft = (input: Draft = {}) => ({
      id: crypto.randomUUID(),
      mailboxId: input.mailboxId ?? null,
      name: input.name ?? "Digest",
      enabled: input.enabled ?? true,
      conditions: input.conditions ?? { from: "digest@remote.example.test" },
      actions: input.actions ?? { star: true },
    });
    async function create(input: Draft = {}) {
      const response = await post("/api/mail-filters", draft(input));
      assert.equal(response.status, 200, await response.clone().text());
      return mailFilterSchema.parse(((await response.json()) as { filter: MailFilter }).filter);
    }
    async function list(cookie = owner.cookie) {
      const response = await t.request("/api/mail-filters", { cookie });
      assert.equal(response.status, 200);
      return listMailFilters.response.parse(await response.json());
    }
    return {
      t,
      db,
      box,
      orgId,
      owner,
      membership,
      named,
      logs,
      deliver,
      post,
      draft,
      create,
      list,
      calls: () => calls,
      log,
      /** Binds a queue, so arrival work waits for a consumer instead of running inline. */
      useQueue() {
        const sent: unknown[] = [];
        t.env.MAIL_JOBS = {
          async send(body: unknown) {
            sent.push(JSON.parse(JSON.stringify(body)));
            return {};
          },
        } as unknown as NonNullable<AppBindings["MAIL_JOBS"]>;
        return sent;
      },
      /** Binds a model; tests without it run with AI unavailable. */
      useModel(next: Reply = {}) {
        reply = next;
        t.env.AI = ai;
      },
      duringInference(action: () => Promise<void>) {
        duringInference = action;
      },
    };
  });
}

function batch(bodies: unknown[], attempts = 1, queue = "senlo-mail-jobs-development") {
  const outcomes: { acked: boolean; retry?: number }[] = bodies.map(() => ({ acked: false }));
  return {
    outcomes,
    batch: {
      queue,
      metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
      messages: bodies.map((body, index) => ({
        id: `message-${index}`,
        timestamp: new Date(),
        body,
        attempts,
        ack() {
          outcomes[index]!.acked = true;
        },
        retry(options?: { delaySeconds?: number }) {
          outcomes[index]!.retry = options?.delaySeconds ?? 0;
        },
      })),
    } as unknown as MessageBatch<unknown>,
  };
}

/** A second account joined to the owner's workspace with `role`. */
async function teammate(f: Awaited<ReturnType<typeof setup>>, role: string) {
  const email = `filters-${role}-${crypto.randomUUID()}@example.test`;
  const person = await f.t.signUp(email);
  const [theirs] = await f.db.select({ id: user.id }).from(user).where(eq(user.email, email));
  assert.ok(theirs);
  await f.db.insert(member).values({
    id: crypto.randomUUID(),
    organizationId: f.orgId,
    userId: theirs.id,
    role,
    createdAt: new Date(),
  });
  await f.db
    .update(session)
    .set({ activeOrganizationId: f.orgId })
    .where(eq(session.userId, theirs.id));
  return person;
}

test("members read filters; only owners and admins of the workspace change them", async () => {
  const f = await setup();
  try {
    assert.equal((await f.t.request("/api/mail-filters")).status, 401);
    assert.deepEqual(await f.list(), { filters: [], canManage: true });

    const input = f.draft({ actions: { categoryId: f.named("Updates").id, star: true } });
    const created = await f.post("/api/mail-filters", input);
    assert.equal(created.status, 200);
    const filter = mailFilterSchema.parse(((await created.json()) as { filter: unknown }).filter);
    assert.equal(filter.revision, 0);
    assert.equal(filter.position, 1);
    assert.deepEqual(filter.actions, {
      categoryId: f.named("Updates").id,
      star: true,
      markRead: false,
      trash: false,
      endpointUrl: null,
    });
    assert.equal(filter.conditions.fromMatch, "contains");
    // An exact retry returns the saved filter; the same ID with other choices conflicts.
    assert.equal((await f.post("/api/mail-filters", input)).status, 200);
    assert.equal((await f.post("/api/mail-filters", { ...input, name: "Other" })).status, 409);
    assert.equal((await f.list()).filters.length, 1);

    const member = await teammate(f, "member");
    const seen = await f.list(member.cookie);
    assert.equal(seen.canManage, false);
    assert.equal(seen.filters[0]?.id, filter.id);
    assert.equal((await f.post("/api/mail-filters", f.draft(), member.cookie)).status, 403);
    const edit = { ...input, revision: 0, name: "Renamed" };
    assert.equal(
      (await f.post(`/api/mail-filters/${filter.id}`, edit, member.cookie, "PUT")).status,
      403,
    );
    assert.equal(
      (await f.post(`/api/mail-filters/${filter.id}/remove`, { revision: 0 }, member.cookie))
        .status,
      403,
    );
    assert.equal(
      (await f.post("/api/mail-filters/order", { ids: [filter.id] }, member.cookie)).status,
      403,
    );

    // Another workspace cannot read, change or reuse this filter's ID.
    const stranger = await f.t.signUp("filters-stranger@example.test");
    assert.deepEqual((await f.list(stranger.cookie)).filters, []);
    assert.equal(
      (await f.post(`/api/mail-filters/${filter.id}`, edit, stranger.cookie, "PUT")).status,
      404,
    );
    assert.equal(
      (await f.post(`/api/mail-filters/${filter.id}/remove`, { revision: 0 }, stranger.cookie))
        .status,
      404,
    );
    assert.equal(
      (await f.post("/api/mail-filters/order", { ids: [filter.id] }, stranger.cookie)).status,
      409,
    );
    assert.equal((await f.post("/api/mail-filters", input, stranger.cookie)).status, 409);
    // Its mailbox and category are not theirs to name either.
    assert.equal(
      (await f.post("/api/mail-filters", f.draft({ mailboxId: f.box.id }), stranger.cookie)).status,
      404,
    );
    assert.equal(
      (
        await f.post(
          "/api/mail-filters",
          f.draft({ actions: { categoryId: f.named("Updates").id } }),
          stranger.cookie,
        )
      ).status,
      404,
    );
    assert.equal((await f.list()).filters[0]?.name, "Digest");
  } finally {
    await f.t.dispose();
  }
});

test("a filter needs a condition and an action; edits use the saved revision", async () => {
  const f = await setup();
  try {
    for (const bad of [
      f.draft({ conditions: {} }),
      f.draft({ conditions: { from: "   " } }),
      f.draft({ actions: {} }),
      f.draft({ actions: { archive: true } }),
      f.draft({ actions: { endpointUrl: "http://hooks.example.com/in" } }),
      f.draft({ actions: { endpointUrl: "https://10.0.0.1/in" } }),
      f.draft({ conditions: { subjectContains: "x".repeat(501) } }),
      f.draft({ name: "" }),
      { ...f.draft(), id: "not-a-uuid" },
    ])
      assert.equal((await f.post("/api/mail-filters", bad)).status, 422);
    assert.equal(
      (await f.post("/api/mail-filters", f.draft({ mailboxId: "missing" }))).status,
      404,
    );
    assert.equal(
      (await f.post("/api/mail-filters", f.draft({ actions: { categoryId: "missing" } }))).status,
      404,
    );

    const filter = await f.create();
    const edit = (revision: number, name: string) =>
      f.post(
        `/api/mail-filters/${filter.id}`,
        { ...f.draft({ name, actions: { markRead: true } }), id: undefined, revision },
        f.owner.cookie,
        "PUT",
      );
    const saved = await edit(0, "Read digests");
    assert.equal(saved.status, 200);
    const next = mailFilterSchema.parse(((await saved.json()) as { filter: unknown }).filter);
    assert.equal(next.revision, 1);
    assert.equal(next.actions.star, false);
    assert.equal(next.actions.markRead, true);
    assert.equal((await edit(0, "Stale")).status, 409);
    assert.equal(
      (await f.post(`/api/mail-filters/${filter.id}/remove`, { revision: 0 })).status,
      409,
    );
    assert.equal((await f.list()).filters[0]?.name, "Read digests");
  } finally {
    await f.t.dispose();
  }
});

test("order is saved whole, the count is capped and removal is journalled for restores", async () => {
  const f = await setup();
  try {
    const a = await f.create({ name: "A" }),
      b = await f.create({ name: "B" }),
      c = await f.create({ name: "C" });
    assert.deepEqual(
      (await f.list()).filters.map((row) => row.name),
      ["A", "B", "C"],
    );
    const order = (ids: string[]) => f.post("/api/mail-filters/order", { ids });
    assert.equal((await order([c.id, a.id])).status, 409, "a partial list changes nothing");
    assert.equal((await order([c.id, a.id, a.id])).status, 422);
    assert.equal((await order([c.id, a.id, crypto.randomUUID()])).status, 409);
    const moved = await order([c.id, a.id, b.id]);
    assert.equal(moved.status, 200);
    assert.deepEqual(
      (await f.list()).filters.map((row) => row.name),
      ["C", "A", "B"],
    );

    const removed = await f.post(`/api/mail-filters/${a.id}/remove`, { revision: 0 });
    assert.equal(removed.status, 200);
    assert.deepEqual(
      (await f.list()).filters.map((row) => row.name),
      ["C", "B"],
    );
    // Identifiers only, and the replay removes a restored copy again.
    const journal = await journalEntries(f.t.env);
    assert.deepEqual(
      journal.map((entry) => [entry.kind, entry.organizationId, entry.subjects]),
      [["mail_filter_removed", f.orgId, [a.id]]],
    );
    assert.deepEqual(replayStatements(journal[0]!, Date.now()), [
      { sql: "DELETE FROM mail_filter WHERE id=? AND organization_id=?", params: [a.id, f.orgId] },
    ]);

    // A new filter goes last; the cap counts every filter of the workspace.
    const d = await f.create({ name: "D" });
    assert.ok(d.position > b.position);
    const now = Date.now();
    const bulk = Array.from({ length: MAX_MAIL_FILTERS - 3 }, (_, index) => ({
      id: crypto.randomUUID(),
      organizationId: f.orgId,
      name: `Bulk ${index}`,
      enabled: false,
      position: 100 + index,
      conditions: d.conditions,
      star: true,
      createdAt: now,
    }));
    // D1 binds at most 100 values per statement.
    for (let at = 0; at < bulk.length; at += 5)
      await f.db.insert(mailFilter).values(bulk.slice(at, at + 5));
    assert.equal((await f.list()).filters.length, MAX_MAIL_FILTERS);
    const full = await f.post("/api/mail-filters", f.draft());
    assert.equal(full.status, 409);
    assert.match(await full.text(), /at most 50 automations/);
  } finally {
    await f.t.dispose();
  }
});

test("each condition matches literally and every action applies, without a model", async () => {
  const f = await setup();
  try {
    const updates = f.named("Updates");
    await f.create({
      name: "Sender",
      conditions: { from: "DIGEST@remote.example.test", fromMatch: "is" },
      actions: { categoryId: updates.id },
    });
    await f.create({
      name: "Domain",
      conditions: { from: "@Billing.example.test", fromMatch: "is" },
      actions: { star: true },
    });
    await f.create({
      name: "Name",
      conditions: { from: "weekly bulletin" },
      actions: { markRead: true },
    });
    await f.create({
      name: "Copied",
      conditions: { recipientContains: "team@partner.example.test" },
      actions: { trash: true },
    });
    await f.create({
      name: "Subject",
      conditions: { subjectContains: "100% off_" },
      actions: { trash: true },
    });
    await f.create({
      name: "Words",
      conditions: { bodyContains: "unsubscribe here" },
      actions: { trash: true },
    });
    await f.create({
      name: "Files",
      conditions: { hasAttachment: true, subjectContains: "report" },
      actions: { star: true },
    });

    const sender = await f.deliver();
    assert.equal(sender.categoryId, updates.id);
    assert.equal(sender.classificationModel, null);
    assert.equal(sender.confidence, null);
    assert.equal(sender.folder, "inbox");
    assert.equal(sender.unread, true);
    assert.ok(sender.filterId);
    // `is` needs the whole address: a longer one, or a subdomain, is another sender.
    const near = await f.deliver({ from: "weekly-digest@remote.example.test" });
    assert.equal(near.filterId, null);
    assert.equal(near.categoryId, null);

    const domain = await f.deliver({ from: "invoices@billing.example.test" });
    assert.equal(domain.starred, true);
    assert.equal((await f.deliver({ from: "x@eu.billing.example.test" })).starred, false);

    const name = await f.deliver({ from: "news@other.example.test", name: "Weekly Bulletin" });
    assert.equal(name.unread, false);
    assert.equal(name.folder, "inbox");

    const copied = await f.deliver({
      from: "someone@other.example.test",
      cc: "Team <team@partner.example.test>",
    });
    assert.equal(copied.folder, "trash");
    assert.equal(copied.unread, true);

    const subject = await f.deliver({
      from: "shop@other.example.test",
      subject: "Today: 100% OFF_ everything",
    });
    assert.equal(subject.folder, "trash");
    // No wildcards: percent and underscore are literal characters.
    const literal = await f.deliver({ from: "shop@other.example.test", subject: "100 off! now" });
    assert.equal(literal.folder, "inbox");

    const words = await f.deliver({
      from: "list@other.example.test",
      body: "Thanks for reading.\r\nUnsubscribe HERE at any time.",
    });
    assert.equal(words.folder, "trash");

    const withFile = await f.deliver({
      from: "ops@other.example.test",
      subject: "Monthly report",
      attachment: true,
    });
    assert.equal(withFile.starred, true);
    const without = await f.deliver({ from: "ops@other.example.test", subject: "Monthly report" });
    assert.equal(without.starred, false);
    assert.equal(f.calls(), 0);

    // The message tells the reader which filter acted.
    const shown = (await (
      await f.t.request(`/api/mail/${sender.id}`, { cookie: f.owner.cookie })
    ).json()) as { message: { filterId: string | null } };
    assert.equal(shown.message.filterId, sender.filterId);
    assert.ok(f.logs.some((entry) => entry.event === "mail.categorised" && entry.filtered));
  } finally {
    await f.t.dispose();
  }
});

test("matching filters combine in the saved order; disabled and other-mailbox filters stay out", async () => {
  const f = await setup();
  try {
    const updates = f.named("Updates"),
      work = f.named("Work");
    const otherBox = crypto.randomUUID();
    await f.db.insert(mailbox).values({
      id: otherBox,
      organizationId: f.orgId,
      address: "second@filters.example.test",
      name: "Second",
    });
    const first = await f.create({
      name: "File and star",
      conditions: { subjectContains: "digest" },
      actions: { categoryId: work.id, star: true },
    });
    await f.create({
      name: "Later category and read",
      conditions: { from: "remote.example.test" },
      actions: { categoryId: updates.id, markRead: true },
    });
    await f.create({
      name: "Disabled",
      enabled: false,
      conditions: { subjectContains: "digest" },
      actions: { trash: true },
    });
    await f.create({
      name: "Other mailbox",
      mailboxId: otherBox,
      conditions: { subjectContains: "digest" },
      actions: { markRead: true },
    });
    const row = await f.deliver();
    assert.equal(row.filterId, first.id, "the first matching filter is recorded");
    assert.equal(row.categoryId, work.id, "the first category wins");
    assert.equal(row.starred, true);
    assert.equal(row.folder, "inbox");
    assert.equal(row.unread, false, "the later filter's actions add up");

    // Trash applies once a later filter asks for it.
    await f.create({
      name: "Trash digests",
      conditions: { subjectContains: "digest" },
      actions: { trash: true },
    });
    const trashed = await f.deliver();
    assert.equal(trashed.folder, "trash");
    assert.equal(trashed.categoryId, work.id);
    assert.ok(trashed.folderChangedAt, "retention starts counting");

    // Reordering changes which category wins.
    const ids = (await f.list()).filters.map((filter) => filter.id);
    const second = ids[1]!;
    assert.equal(
      (
        await f.post("/api/mail-filters/order", {
          ids: [second, ...ids.filter((id) => id !== second)],
        })
      ).status,
      200,
    );
    assert.equal((await f.deliver()).categoryId, updates.id);
  } finally {
    await f.t.dispose();
  }
});

test("spam is decided first: quarantined mail is never filtered", async () => {
  const f = await setup();
  try {
    f.useModel({ spam: 0.99 });
    const filter = await f.create({
      conditions: { from: "remote.example.test" },
      actions: { categoryId: f.named("Updates").id, star: true, trash: true },
    });
    // The model files only unverified mail (ADR 0225).
    const spam = await f.deliver();
    assert.equal(spam.folder, "spam");
    assert.equal(spam.spamSource, "automatic");
    assert.equal(spam.filterId, null);
    assert.equal(spam.starred, false);
    assert.equal(spam.categoryId, null);

    // A remembered block for this verified sender goes to Spam without the model or a filter.
    f.useModel({ spam: 0.01 });
    const clean = await f.deliver({ headers: VERIFIED, from: "known@remote.example.test" });
    assert.equal(clean.filterId, filter.id);
    await setSpamVerdict(f.t.env, f.orgId, f.membership.userId, clean.id, {
      verdict: "spam",
      revision: clean.spamRevision,
    });
    const calls = f.calls();
    const blocked = await f.deliver({ headers: VERIFIED, from: "known@remote.example.test" });
    assert.equal(blocked.folder, "spam");
    assert.equal(blocked.filterId, null);
    assert.equal(f.calls(), calls);

    // Not spam returns the copy to Inbox; filters only run on arrival.
    const [restored] = await f.db.select().from(mail).where(eq(mail.id, blocked.id));
    await setSpamVerdict(f.t.env, f.orgId, f.membership.userId, blocked.id, {
      verdict: "not_spam",
      revision: restored!.spamRevision,
    });
    const [after] = await f.db.select().from(mail).where(eq(mail.id, blocked.id));
    assert.equal(after?.folder, "inbox");
    assert.equal(after?.filterId, null);
    assert.equal(after?.starred, false);
  } finally {
    await f.t.dispose();
  }
});

test("a filter's category replaces the model's pick and its archive switch still applies", async () => {
  const f = await setup();
  try {
    const updates = f.named("Updates"),
      work = f.named("Work");
    f.useModel({ category: work.id });
    // Without a filter the model files it.
    const plain = await f.deliver({ from: "colleague@other.example.test", subject: "Planning" });
    assert.equal(plain.categoryId, work.id);
    assert.equal(plain.classificationModel, "clef-flash");
    assert.equal(plain.filterId, null);

    await f.create({ actions: { categoryId: updates.id } });
    const filed = await f.deliver();
    assert.equal(filed.categoryId, updates.id);
    assert.equal(filed.classificationModel, null, "reads as a filing, never as a model answer");
    assert.equal(filed.confidence, null);
    assert.equal(filed.folder, "inbox");

    // A filter without a category keeps the model's pick and adds its own actions.
    await f.create({
      name: "Star planning",
      conditions: { subjectContains: "planning" },
      actions: { star: true },
    });
    const both = await f.deliver({ from: "colleague@other.example.test", subject: "Planning" });
    assert.equal(both.categoryId, work.id);
    assert.equal(both.classificationModel, "clef-flash");
    assert.equal(both.starred, true);

    // A later manual filing is an ordinary edit and stays.
    const manual = await f.t.request(`/api/mail/${filed.id}`, {
      method: "PATCH",
      cookie: f.owner.cookie,
      body: JSON.stringify({ categoryId: work.id }),
    });
    assert.equal(manual.status, 200);
    const result = await categoriseIncoming(f.t.env, f.orgId, filed.id);
    assert.deepEqual(result, {
      outcome: "already_classified",
      spam: false,
      filtered: true,
      callIds: [],
    });
    const [kept] = await f.db.select().from(mail).where(eq(mail.id, filed.id));
    assert.equal(kept?.categoryId, work.id);
  } finally {
    await f.t.dispose();
  }
});

test("a person's move, filing or filter edit made meanwhile wins", async () => {
  const f = await setup();
  try {
    const updates = f.named("Updates"),
      work = f.named("Work");
    f.useModel();
    await f.create({ actions: { categoryId: updates.id, trash: true, star: true } });
    const arriving = async () => {
      const [row] = await f.db
        .select()
        .from(mail)
        .where(
          and(
            eq(mail.organizationId, f.orgId),
            eq(mail.folder, "inbox"),
            eq(mail.subject, "Arriving"),
          ),
        );
      assert.ok(row);
      return row;
    };

    // The person moves the message while the model is thinking.
    f.duringInference(async () => {
      await f.db
        .update(mail)
        .set({ folder: "trash" })
        .where(eq(mail.id, (await arriving()).id));
    });
    const moved = await f.deliver({ subject: "Arriving" });
    assert.equal(moved.folder, "trash");
    assert.equal(moved.filterId, null);
    assert.equal(moved.starred, false);

    // The person files it under Work during inference, as the app's PATCH does.
    let patched = 0;
    f.duringInference(async () => {
      const response = await f.t.request(`/api/mail/${(await arriving()).id}`, {
        method: "PATCH",
        cookie: f.owner.cookie,
        body: JSON.stringify({ categoryId: work.id }),
      });
      patched = response.status;
    });
    const refiled = await f.deliver({ subject: "Arriving" });
    assert.equal(patched, 200);
    assert.equal(refiled.categoryId, work.id, "the person's category stays");
    assert.equal(refiled.classificationModel, null);
    assert.equal(refiled.filterId, null);
    assert.equal(refiled.folder, "inbox");
    assert.equal(refiled.starred, false);
    await f.db.update(mail).set({ subject: "Done" }).where(eq(mail.id, refiled.id));

    // The person filed it before a delayed job read the message.
    f.duringInference(async () => {});
    const early = crypto.randomUUID();
    await f.db.insert(mail).values({
      id: early,
      organizationId: f.orgId,
      mailboxId: f.box.id,
      from: "digest@remote.example.test",
      to: f.box.address,
      subject: "Weekly digest",
      text: "Filed by hand before the job ran.",
      receivedAt: new Date().toISOString(),
      source: "inbound",
      categoryId: work.id,
    });
    const calls = f.calls();
    const delayed = await categoriseIncoming(f.t.env, f.orgId, early);
    assert.deepEqual(delayed, {
      outcome: "already_classified",
      spam: false,
      filtered: false,
      callIds: [],
    });
    assert.equal(f.calls(), calls, "the model is not asked to replace a person's filing");
    const [kept] = await f.db.select().from(mail).where(eq(mail.id, early));
    assert.equal(kept?.categoryId, work.id);
    assert.equal(kept?.filterId, null);
    assert.equal(kept?.folder, "inbox");
    assert.equal(kept?.starred, false);

    // The filter is edited during inference: the stale plan is dropped.
    f.duringInference(async () => {
      await f.db
        .update(mailFilter)
        .set({ revision: 5 })
        .where(eq(mailFilter.organizationId, f.orgId));
    });
    const stale = await f.deliver();
    assert.equal(stale.filterId, null);
    assert.equal(stale.folder, "inbox");
  } finally {
    await f.t.dispose();
  }
});

test("a failed model call applies no filter while a retry can still answer the spam question", async () => {
  const f = await setup();
  try {
    const updates = f.named("Updates");
    f.useModel();
    f.useQueue();
    await f.create({ actions: { categoryId: updates.id, trash: true, star: true } });
    await f.create({
      name: "Read digests",
      conditions: { subjectContains: "digest" },
      actions: { markRead: true },
    });
    const state = async (id: string) =>
      (await f.db.select().from(mail).where(eq(mail.id, id)).limit(1))[0]!;
    const untouched = (row: Awaited<ReturnType<typeof state>>) => {
      assert.equal(row.filterId, null);
      assert.equal(row.folder, "inbox");
      assert.equal(row.categoryId, null);
      assert.equal(row.starred, false);
      assert.equal(row.unread, true);
    };
    f.duringInference(async () => {
      throw new Error("model unavailable");
    });

    // The queued job fails: nothing is filed, starred or read; the job retries.
    const spam = await f.deliver();
    untouched(spam);
    const job = (mailId: string) => ({
      kind: "inbound" as const,
      organizationId: f.orgId,
      mailId,
      extractionIds: [],
      awaitingCategory: false,
    });
    const first = batch([job(spam.id)]);
    await consumeMailJobs(first.batch, f.t.env, f.log);
    assert.deepEqual(first.outcomes, [{ acked: false, retry: 30 }]);
    untouched(await state(spam.id));

    // The retry answers "spam": the copy goes to Spam exactly as it arrived.
    f.duringInference(async () => {});
    f.useModel({ spam: 0.99 });
    const retried = batch([job(spam.id)], 2);
    await consumeMailJobs(retried.batch, f.t.env, f.log);
    assert.deepEqual(retried.outcomes, [{ acked: true }]);
    const quarantined = await state(spam.id);
    assert.equal(quarantined.folder, "spam");
    assert.equal(quarantined.spamSource, "automatic");
    assert.equal(quarantined.filterId, null);
    assert.equal(quarantined.starred, false);
    assert.equal(quarantined.unread, true);
    assert.equal(quarantined.categoryId, null);

    // Another arrival: the retry answers "not spam", and only then the filters act.
    f.duringInference(async () => {
      throw new Error("model unavailable");
    });
    const wanted = await f.deliver();
    await assert.rejects(categoriseIncoming(f.t.env, f.orgId, wanted.id));
    untouched(await state(wanted.id));
    f.duringInference(async () => {});
    f.useModel({ spam: 0.01 });
    const calls = f.calls();
    const settled = await categoriseIncoming(f.t.env, f.orgId, wanted.id);
    assert.deepEqual(settled, { outcome: "classified", spam: false, filtered: true, callIds: [] });
    const filed = await state(wanted.id);
    assert.equal(filed.categoryId, updates.id);
    assert.equal(filed.folder, "trash");
    assert.equal(filed.starred, true);
    assert.equal(filed.unread, false);
    // A filtered copy is finished: a repeated job asks nothing.
    assert.deepEqual(await categoriseIncoming(f.t.env, f.orgId, wanted.id), {
      outcome: "already_classified",
      spam: false,
      filtered: true,
      callIds: [],
    });
    assert.equal(f.calls(), calls + 1);
  } finally {
    await f.t.dispose();
  }
});

test("once no retry follows, filters act: exhausted retries and in-invocation work", async () => {
  const f = await setup();
  try {
    const updates = f.named("Updates");
    f.useModel();
    await f.create({ actions: { categoryId: updates.id, trash: true, star: true } });
    f.duringInference(async () => {
      throw new Error("model unavailable");
    });
    const state = async (id: string) =>
      (await f.db.select().from(mail).where(eq(mail.id, id)).limit(1))[0]!;

    // Without a queue the arrival work is not retried, so the failure is final.
    const inline = await f.deliver();
    assert.equal(inline.categoryId, updates.id);
    assert.equal(inline.folder, "trash");
    assert.equal(inline.starred, true);
    assert.equal(inline.spamVerdict, "unknown");

    // With a queue, the dead-letter consumer makes the final attempt.
    f.useQueue();
    const queued = await f.deliver();
    assert.equal(queued.filterId, null);
    const body = {
      kind: "inbound",
      organizationId: f.orgId,
      mailId: queued.id,
      extractionIds: [],
      awaitingCategory: false,
    };
    for (const attempts of [1, 2, 3, 4]) {
      const attempt = batch([body], attempts);
      await consumeMailJobs(attempt.batch, f.t.env, f.log);
      assert.equal(attempt.outcomes[0]?.acked, false);
      assert.equal((await state(queued.id)).filterId, null, `attempt ${attempts}`);
    }
    const calls = f.calls();
    const dead = batch([body], 4, "senlo-mail-jobs-dlq-development");
    await consumeDeadMailJobs(dead.batch, f.log, f.t.env);
    assert.deepEqual(dead.outcomes, [{ acked: true }]);
    assert.equal(f.calls(), calls + 1, "one last model call");
    const final = await state(queued.id);
    assert.equal(final.categoryId, updates.id);
    assert.equal(final.folder, "trash");
    assert.equal(final.starred, true);
    assert.equal(final.spamVerdict, "unknown");
    assert.ok(f.logs.some((entry) => entry.event === "mail.job_dead_lettered"));
    assert.ok(f.logs.some((entry) => entry.event === "mail.dead_letter_settle_failed"));

    // Mail no filter matches is left as it arrived.
    const plain = await f.deliver({ from: "other@elsewhere.example.test", subject: "Plain" });
    const gone = batch([{ ...body, mailId: plain.id }], 4, "senlo-mail-jobs-dlq-development");
    await consumeDeadMailJobs(gone.batch, f.log, f.t.env);
    assert.deepEqual(gone.outcomes, [{ acked: true }]);
    const left = await state(plain.id);
    assert.equal(left.filterId, null);
    assert.equal(left.folder, "inbox");
  } finally {
    await f.t.dispose();
  }
});

test("a filter row that cannot be read is skipped by ID and never stops arrival or spam handling", async () => {
  const f = await setup();
  try {
    const good = await f.create({ actions: { star: true } });
    const insert = (id: string, conditions: string, position: number) =>
      f.t.env.DB.prepare(
        `INSERT INTO mail_filter (id, organization_id, name, enabled, position, conditions, trash, created_at)
         VALUES (?, ?, 'Private name', 1, ?, ?, 1, ?)`,
      )
        .bind(id, f.orgId, position, conditions, Date.now())
        .run();
    await insert("broken-json", "{not json", -2);
    await insert(
      "broken-shape",
      JSON.stringify({ from: 5, subjectContains: ["secret words"] }),
      -1,
    );

    const row = await f.deliver();
    assert.equal(row.filterId, good.id);
    assert.equal(row.starred, true);
    assert.equal(row.folder, "inbox", "the unreadable Trash filters did nothing");
    const invalid = f.logs.filter((entry) => entry.event === "mail.filter_invalid");
    assert.deepEqual(invalid.map((entry) => entry.filterId).sort(), [
      "broken-json",
      "broken-shape",
    ]);
    assert.equal(
      invalid.every((entry) => entry.level === "error"),
      true,
    );
    const text = JSON.stringify(f.logs);
    for (const secret of ["Private name", "secret words", "not json", "digest@remote"])
      assert.equal(text.includes(secret), false, secret);

    // Spam handling still runs first for the workspace.
    f.useModel({ spam: 0.99 });
    const spam = await f.deliver({ from: "offers@bulk.example.test" });
    assert.equal(spam.folder, "spam");
    assert.equal(spam.filterId, null);

    // The page still lists them, with no conditions, so they can be edited or removed.
    const listed = (await f.list()).filters;
    assert.equal(listed.length, 3);
    const broken = listed.find((filter) => filter.id === "broken-json");
    assert.equal(broken?.conditions.from, "");
    assert.equal(
      (await f.post("/api/mail-filters/broken-json/remove", { revision: 0 })).status,
      200,
    );
    assert.equal(
      (
        await f.post(
          "/api/mail-filters/broken-shape",
          { ...f.draft({ name: "Repaired" }), id: undefined, revision: 0 },
          f.owner.cookie,
          "PUT",
        )
      ).status,
      200,
    );
    f.useModel({ spam: 0.01 });
    assert.equal((await f.deliver()).filterId, "broken-shape");
  } finally {
    await f.t.dispose();
  }
});

test("a deleted category leaves the filter's other actions; imports and sent mail are never filtered", async () => {
  const f = await setup();
  try {
    const updates = f.named("Updates");
    const filter = await f.create({ actions: { categoryId: updates.id, star: true } });
    const only = await f.create({
      name: "Only a category",
      conditions: { subjectContains: "digest" },
      actions: { categoryId: updates.id },
    });
    const removed = await f.t.request(`/api/categories/${updates.id}`, {
      method: "DELETE",
      cookie: f.owner.cookie,
    });
    assert.equal(removed.status, 200);
    const saved = (await f.list()).filters;
    assert.equal(saved.find((row) => row.id === filter.id)?.actions.categoryId, null);
    assert.equal(saved.find((row) => row.id === only.id)?.actions.categoryId, null);
    const row = await f.deliver();
    assert.equal(row.starred, true);
    assert.equal(row.categoryId, null);
    assert.equal(row.filterId, filter.id, "a filter with nothing left to do is skipped");

    // Imported history and the workspace's own sent mail match the conditions but are not arrivals.
    const base = {
      organizationId: f.orgId,
      mailboxId: f.box.id,
      from: "digest@remote.example.test",
      to: f.box.address,
      subject: "Weekly digest",
      text: "Imported body.",
      receivedAt: new Date().toISOString(),
    };
    const imported = crypto.randomUUID(),
      sent = crypto.randomUUID();
    await f.db.insert(mail).values([
      { ...base, id: imported, source: "import" },
      { ...base, id: sent, source: "native", originFolder: "sent", folder: "sent" },
    ]);
    for (const id of [imported, sent]) {
      const result = await categoriseIncoming(f.t.env, f.orgId, id);
      assert.deepEqual(result, {
        outcome: "skipped_not_incoming",
        spam: false,
        filtered: false,
        callIds: [],
      });
      const [after] = await f.db.select().from(mail).where(eq(mail.id, id));
      assert.equal(after?.filterId, null);
      assert.equal(after?.starred, false);
    }
  } finally {
    await f.t.dispose();
  }
});
