import assert from "node:assert/strict";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { finishFixtureSetup } from "../support/fixture-setup.ts";
import { createDb } from "../../src/worker/db/client.ts";
import {
  mail,
  mailAutoReply,
  mailbox,
  mailSendAttempt,
  mailSenderRule,
  member,
} from "../../src/worker/db/schema/index.ts";
import { AUTO_REPLY_DAILY_LIMIT } from "../../src/core/contracts/mailbox-settings.ts";
import { receiveInbound } from "../../src/worker/inbound.ts";
import {
  AUTO_REPLY_PENDING_MS,
  AUTO_REPLY_WINDOW_MS,
  autoReplySuppression,
  echoedSubject,
  replyAddress,
  sendAutoReply,
  sweepAutoReplies,
} from "../../src/worker/mail-auto-reply.ts";
import { consumeDeadMailJobs } from "../../src/worker/mail-jobs.ts";
import { sendOwnedDraft } from "../../src/worker/mail-send.ts";
import type { AppBindings } from "../../src/worker/env.ts";
import type { OutgoingEmail } from "../../src/worker/email/index.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

const encoder = new TextEncoder();
const SENDER = "friend@remote.example.test";
const authResults = (domain: string, dmarc = "pass") =>
  `Authentication-Results: mx.cloudflare.net; spf=pass smtp.mailfrom=${domain}; dkim=pass header.d=${domain}; dmarc=${dmarc} header.from=${domain}`;
// Cloudflare's receiving hop; its Authentication-Results sits above it (ADR 0165).
const CF_HOP =
  "Received: from mail.remote.example.test (mail.remote.example.test [192.0.2.10]) by mx.cloudflare.net (Postfix) with ESMTPS id 4Xyz; Sat, 31 Oct 2026 10:00:00 +0000";

// The layout Email Routing writes on real mail (2026-11-11): its hop on top,
// then its ARC set and Received-SPF, then its results (ADR 0225).
const routedTrace = (domain: string, dmarc: string) => [
  "Received: from mail.remote.example.test (192.0.2.20) by cloudflare-email.net (cloudflare) id abc for <x@example.test>; Tue, 10 Nov 2026 21:11:08 +0000",
  "ARC-Seal: i=1; a=rsa-sha256; s=cf2024-1; d=cloudflare-email.net; cv=none; b=sig",
  "ARC-Message-Signature: i=1; a=rsa-sha256; d=cloudflare-email.net; b=sig",
  `ARC-Authentication-Results: i=1; mx.cloudflare.net; dmarc=${dmarc}`,
  "Received-SPF: pass (mx.cloudflare.net: domain designates 192.0.2.20 as permitted sender)",
  `Authentication-Results: mx.cloudflare.net; dkim=pass header.i=@${domain}; dmarc=${dmarc} header.from=${domain} policy.dmarc=quarantine; spf=pass (mx.cloudflare.net: ok); arc=none`,
];

interface Delivery {
  from?: string;
  envelopeFrom?: string;
  /** To header; the mailbox address by default. */
  to?: string;
  cc?: string;
  headers?: string[];
  /** Cloudflare's DMARC result; null leaves the message unauthenticated. */
  dmarc?: "pass" | "fail" | "none" | null;
  /** Write the trace headers as Email Routing really does (ADR 0225). */
  routed?: boolean;
  /** The whole From header value, as written by the sender. */
  rawFrom?: string;
  /** The domain Cloudflare reports as verified, when it is not From's. */
  verifiedDomain?: string;
  subject?: string;
}

async function setup() {
  const t = await createTestApp();
  return finishFixtureSetup(t, async () => {
    const owner = await t.signUp(`auto-reply-${crypto.randomUUID()}@example.test`);
    const { mailboxes } = (await (
      await t.request("/api/mailboxes", { cookie: owner.cookie })
    ).json()) as { mailboxes: { id: string }[] };
    const db = createDb(t.env.DB),
      [box] = await db.select().from(mailbox).where(eq(mailbox.id, mailboxes[0]!.id));
    assert.ok(box);
    const [membership] = await db
      .select()
      .from(member)
      .where(eq(member.organizationId, box.organizationId));
    const sent: OutgoingEmail[] = [];
    const sender = {
      provider: "test",
      async send(message: OutgoingEmail) {
        sent.push(message);
      },
    };
    let revision = 0;
    async function configure(overrides: Record<string, unknown> = {}) {
      const response = await t.request(`/api/mailbox-settings/${box!.id}/auto-reply`, {
        method: "PUT",
        cookie: owner.cookie,
        body: JSON.stringify({
          revision,
          enabled: true,
          subject: "Away this week",
          body: "I am away and will answer on Monday.",
          startsAt: null,
          endsAt: null,
          timezone: "Europe/Brussels",
          ...overrides,
        }),
      });
      assert.equal(response.status, 200, await response.clone().text());
      revision++;
    }
    async function deliver(options: Delivery = {}) {
      const from = options.from ?? SENDER,
        domain = options.verifiedDomain ?? from.slice(from.lastIndexOf("@") + 1),
        dmarc = options.dmarc === undefined ? "pass" : options.dmarc,
        messageId = `<${crypto.randomUUID()}@remote.example.test>`;
      const bytes = encoder.encode(
        [
          ...(dmarc
            ? options.routed
              ? routedTrace(domain, dmarc)
              : [authResults(domain, dmarc), CF_HOP]
            : []),
          ...(options.headers ?? []),
          `From: ${options.rawFrom ?? `Friend <${from}>`}`,
          `To: ${options.to ?? box!.address}`,
          ...(options.cc ? [`Cc: ${options.cc}`] : []),
          `Subject: ${options.subject ?? "Lunch on Friday?"}`,
          `Message-ID: ${messageId}`,
          "Content-Type: text/plain; charset=utf-8",
          "",
          "Are you free on Friday?",
          "",
        ].join("\r\n"),
      );
      const pending: Promise<unknown>[] = [];
      const receipt = await receiveInbound(
        {
          from: options.envelopeFrom ?? from,
          to: box!.address,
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
        { dispatchForwarding: false, log: t.log, inline: true, autoReplySender: sender },
      );
      await Promise.all(pending);
      assert.ok(receipt);
      return { mailId: receipt.mailId, messageId };
    }
    const markers = () =>
      db.select().from(mailAutoReply).where(eq(mailAutoReply.mailboxId, box!.id));
    const drafts = () =>
      db
        .select({ id: mail.id })
        .from(mail)
        .where(and(eq(mail.organizationId, box!.organizationId), eq(mail.folder, "drafts")));
    return {
      t,
      db,
      box,
      owner,
      membership: membership!,
      sent,
      sender,
      configure,
      deliver,
      markers,
      drafts,
    };
  });
}

test("an automatic reply answers a verified sender once per window with reply headers, as ordinary sent mail", async () => {
  const s = await setup();
  try {
    // Off: nothing is recorded or sent.
    await s.deliver();
    assert.equal(s.sent.length, 0);
    assert.equal((await s.markers()).length, 0);

    await s.configure();
    const first = await s.deliver();
    assert.equal(s.sent.length, 1);
    const reply = s.sent[0]!;
    assert.equal(reply.from, s.box.address);
    assert.deepEqual(reply.toRecipients, [SENDER]);
    assert.deepEqual([reply.cc, reply.bcc], [[], []]);
    assert.equal(reply.subject, "Away this week");
    assert.equal(reply.text, "I am away and will answer on Monday.");
    assert.equal(reply.headers?.["Auto-Submitted"], "auto-replied");
    assert.equal(reply.headers?.["X-Auto-Response-Suppress"], "All");
    assert.equal(reply.headers?.["In-Reply-To"], first.messageId);
    assert.equal(reply.headers?.References, first.messageId);

    // The reply is ordinary sent mail in the conversation, with one send attempt.
    const [marker] = await s.markers();
    assert.equal(marker!.state, "sent");
    assert.equal(marker!.mailId, first.mailId);
    assert.match(marker!.senderKey, /^[0-9a-f]{64}$/);
    assert.ok(!JSON.stringify(marker).includes("remote.example.test"), "no sender address stored");
    const [stored] = await s.db.select().from(mail).where(eq(mail.id, marker!.replyMailId!));
    assert.equal(stored!.folder, "sent");
    assert.equal(stored!.replyToId, first.mailId);
    assert.equal(stored!.to, SENDER);
    const attempts = await s.db
      .select()
      .from(mailSendAttempt)
      .where(eq(mailSendAttempt.organizationId, s.box.organizationId));
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0]!.state, "accepted");
    assert.equal(attempts[0]!.initiatedBy, s.membership.userId);
    assert.equal((await s.drafts()).length, 0);

    // The same sender again, and a replayed job for the first arrival: no second reply.
    await s.deliver();
    assert.equal(
      await sendAutoReply(s.t.env, s.box.organizationId, first.mailId, { sender: s.sender }),
      "none",
    );
    assert.equal(s.sent.length, 1);
    // Another sender has their own window; this one arrives with the trace
    // headers laid out as Email Routing writes them on real mail.
    await s.deliver({ from: "colleague@other.example.test", routed: true });
    assert.equal(s.sent.length, 2);

    // Once the window has passed the sender is answered again.
    await s.db
      .update(mailAutoReply)
      .set({ createdAt: Date.now() - AUTO_REPLY_WINDOW_MS - 1 })
      .where(eq(mailAutoReply.id, marker!.id));
    await s.deliver();
    assert.equal(s.sent.length, 3);
    // An edited reply reaches a sender who already got the old one, a day
    // after their last reply at the earliest: each row is one reply per day.
    await s.configure({ body: "Back on Tuesday instead." });
    await s.deliver();
    assert.equal(s.sent.length, 3);
    const aged = () =>
      s.db
        .update(mailAutoReply)
        .set({ createdAt: Date.now() - DAY_MS - 1 })
        .where(eq(mailAutoReply.senderKey, marker!.senderKey));
    await aged();
    await s.deliver();
    assert.equal(s.sent.length, 4);
    assert.equal(s.sent[3]!.text, "Back on Tuesday instead.");
    assert.equal((await s.markers()).length, 2, "one row per mailbox and sender");

    // An empty subject answers with the original one.
    await s.configure({ subject: "" });
    await s.db.update(mailAutoReply).set({ createdAt: Date.now() - DAY_MS - 1 });
    await s.deliver({ subject: "Invoice 42" });
    assert.equal(s.sent[4]!.subject, "Auto: Invoice 42");

    // The nightly job removes markers whose window has passed.
    await s.db.update(mailAutoReply).set({ createdAt: Date.now() - AUTO_REPLY_WINDOW_MS - 1 });
    assert.deepEqual(await sweepAutoReplies(s.t.env), { markers: 2, drafts: 0 });
    assert.equal((await s.markers()).length, 0);
  } finally {
    await s.t.dispose();
  }
});

test("automatic, bulk, list, unaddressed, unverified and no-reply mail gets no automatic reply", async () => {
  const s = await setup();
  try {
    await s.configure();
    const silent: [string, Delivery][] = [
      ["Auto-Submitted: auto-replied", { headers: ["Auto-Submitted: auto-replied"] }],
      ["Auto-Submitted: auto-generated", { headers: ["Auto-Submitted: auto-generated (cron)"] }],
      ["Precedence: bulk", { headers: ["Precedence: bulk"] }],
      ["Precedence: list", { headers: ["Precedence: list"] }],
      ["Precedence: junk", { headers: ["Precedence: junk"] }],
      ["List-Id", { headers: ["List-Id: <news.remote.example.test>"] }],
      ["List-Unsubscribe", { headers: ["List-Unsubscribe: <mailto:leave@remote.example.test>"] }],
      ["X-Auto-Response-Suppress", { headers: ["X-Auto-Response-Suppress: OOF"] }],
      ["X-Autoreply", { headers: ["X-Autoreply: yes"] }],
      ["null envelope sender", { envelopeFrom: "" }],
      ["bounce envelope sender", { envelopeFrom: "<>" }],
      ["mailer-daemon envelope", { envelopeFrom: "MAILER-DAEMON@remote.example.test" }],
      ["bounce address envelope", { envelopeFrom: "bounces+abc=x@remote.example.test" }],
      ["no-reply From", { from: "no-reply@remote.example.test" }],
      ["noreply From", { from: "billing-noreply@remote.example.test" }],
      ["donotreply From", { from: "donotreply@remote.example.test" }],
      ["only blind-copied", { to: "someone-else@remote.example.test" }],
      ["DMARC fail", { dmarc: "fail" }],
      ["DMARC fail in the routed layout", { dmarc: "fail", routed: true }],
      ["DMARC none", { dmarc: "none" }],
      ["no Cloudflare authentication", { dmarc: null }],
      ["the mailbox's own address", { from: s.box.address }],
    ];
    for (const [name, options] of silent) {
      await s.deliver(options);
      assert.equal(s.sent.length, 0, name);
      assert.equal((await s.markers()).length, 0, name);
    }
    assert.equal((await s.drafts()).length, 0);
    // Why a turned-on reply stayed silent is logged per arrival, without any address.
    const silences = s.t.logs.filter((record) => record.event === "mail.auto_reply");
    assert.equal(silences.length, silent.length);
    assert.deepEqual([...new Set(silences.map((record) => record.outcome))].sort(), [
      "skipped_automatic_message",
      "skipped_bulk_message",
      "skipped_list_message",
      "skipped_no_reply_sender",
      "skipped_not_addressed",
      "skipped_own_address",
      "skipped_sender_suppressed",
      "skipped_unverified_sender",
    ]);
    assert.equal(
      silences.filter((record) => record.outcome === "skipped_unverified_sender").length,
      4,
      "DMARC fail (both layouts), none and unknown",
    );
    assert.ok(!JSON.stringify(silences).includes("example.test"));

    // "Auto-Submitted: no" and a CC are ordinary personal mail.
    await s.deliver({ headers: ["Auto-Submitted: no"] });
    assert.equal(s.sent.length, 1);
    await s.deliver({
      from: "second@other.example.test",
      to: "someone-else@remote.example.test",
      cc: `Team <team@remote.example.test>, ${s.box.address.toUpperCase()}`,
    });
    assert.equal(s.sent.length, 2);

    // Another mailbox of the same workspace is never answered.
    const sibling = `sibling-${crypto.randomUUID().slice(0, 8)}@example.test`;
    await s.db.insert(mailbox).values({
      id: crypto.randomUUID(),
      organizationId: s.box.organizationId,
      userId: null,
      address: sibling,
      name: "Sibling",
    });
    await s.deliver({ from: sibling });
    assert.equal(s.sent.length, 2);
  } finally {
    await s.t.dispose();
  }
});

test("the suppression decision covers catch-all copies, dates and unreadable headers", () => {
  const base = {
    box: {
      address: "me@example.test",
      autoReplyEnabled: true,
      autoReplyBody: "Away",
      autoReplyStartsAt: 1_000 as number | null,
      autoReplyEndsAt: 2_000 as number | null,
    },
    recipient: "me@example.test",
    envelopeFrom: SENDER,
    from: SENDER,
    senderDmarc: "pass",
    headers: [] as { key: string; value: string }[],
    headersKnown: true,
    headerTo: ["me@example.test"],
    cc: "",
    now: 1_500,
  };
  assert.equal(autoReplySuppression(base), null);
  assert.equal(autoReplySuppression({ ...base, now: 999 }), "off");
  assert.equal(autoReplySuppression({ ...base, now: 2_000 }), "off", "the end is exclusive");
  assert.equal(
    autoReplySuppression({ ...base, box: { ...base.box, autoReplyEnabled: false } }),
    "off",
  );
  assert.equal(autoReplySuppression({ ...base, box: { ...base.box, autoReplyBody: " " } }), "off");
  // A catch-all or operator role copy was delivered for another address.
  assert.equal(
    autoReplySuppression({ ...base, recipient: "anything@example.test" }),
    "other_recipient",
  );
  assert.equal(autoReplySuppression({ ...base, headersKnown: false }), "not_addressed");
  assert.equal(autoReplySuppression({ ...base, senderDmarc: "unknown" }), "unverified_sender");
  assert.equal(
    autoReplySuppression({ ...base, headers: [{ key: "Return-Path", value: "<>" }] }),
    "no_reply_sender",
  );
  for (const address of ["owner-list@x.test", "list-request@x.test", "list-owner@x.test"])
    assert.equal(autoReplySuppression({ ...base, envelopeFrom: address }), "no_reply_sender");
  // Ordinary people whose names only resemble those words still get a reply.
  for (const address of ["owner@x.test", "reply@x.test", "bouncer@x.test"])
    assert.equal(autoReplySuppression({ ...base, envelopeFrom: address, from: address }), null);
});

test("spam, a sending stop, a suspended or departed member and the daily cap send nothing and leave no draft", async () => {
  const s = await setup();
  try {
    await s.configure();
    // A sender the workspace marked as spam is filed in Spam: no reply.
    await s.db.insert(mailSenderRule).values({
      id: crypto.randomUUID(),
      organizationId: s.box.organizationId,
      sender: SENDER,
      verdict: "block",
      updatedAt: Date.now(),
    });
    const spam = await s.deliver();
    const [filed] = await s.db.select().from(mail).where(eq(mail.id, spam.mailId));
    assert.equal(filed!.folder, "spam");
    assert.equal(s.sent.length, 0);
    assert.deepEqual(
      (await s.markers()).map((row) => [row.state, row.reason]),
      [["skipped", "skipped_spam"]],
    );
    // A skipped sender is answered once their mail is wanted again.
    await s.db.delete(mailSenderRule);
    await s.deliver();
    assert.equal(s.sent.length, 1);
    await s.db.delete(mailAutoReply);

    // The operator paused sending for the workspace (ADR 0154).
    await s.t.env.DB.prepare(
      "INSERT INTO operator_restriction(id,kind,subject_id,reason,started_at) VALUES(?,'sending_stop',?,'ticket 1',?)",
    )
      .bind("stop-1", s.box.organizationId, Date.now())
      .run();
    await s.deliver();
    assert.equal(s.sent.length, 1);
    assert.deepEqual(
      (await s.markers()).map((row) => [row.state, row.reason, row.replyMailId]),
      [["skipped", "skipped_refused", null]],
    );
    assert.equal((await s.drafts()).length, 0, "the unsent reply draft is removed");
    await s.t.env.DB.prepare("UPDATE operator_restriction SET lifted_at=? WHERE id='stop-1'")
      .bind(Date.now())
      .run();

    // The member who turned it on is suspended.
    await s.t.env.DB.prepare(
      "INSERT INTO operator_restriction(id,kind,subject_id,reason,started_at) VALUES(?,'account_suspension',?,'ticket 2',?)",
    )
      .bind("suspend-1", s.membership.userId, Date.now())
      .run();
    await s.deliver({ from: "second@other.example.test" });
    assert.equal(s.sent.length, 1);
    await s.t.env.DB.prepare("UPDATE operator_restriction SET lifted_at=? WHERE id='suspend-1'")
      .bind(Date.now())
      .run();

    // The daily cap belongs to the workspace: replies from another of its
    // addresses count, so several addresses cannot spend the sending budget.
    await s.db.delete(mailAutoReply);
    const otherBox = crypto.randomUUID();
    await s.db.insert(mailbox).values({
      id: otherBox,
      organizationId: s.box.organizationId,
      userId: null,
      address: `team-${otherBox.slice(0, 8)}@example.test`,
      name: "Team",
    });
    const earlier = (count: number) =>
      s.db.insert(mailAutoReply).values(
        Array.from({ length: count }, (_, index) => ({
          id: crypto.randomUUID(),
          organizationId: s.box.organizationId,
          mailboxId: otherBox,
          senderKey: `earlier-${crypto.randomUUID()}-${index}`,
          settingRevision: 1,
          state: "sent" as const,
          createdAt: Date.now() - 1_000,
        })),
      );
    await earlier(AUTO_REPLY_DAILY_LIMIT);
    assert.ok(AUTO_REPLY_DAILY_LIMIT <= 10, "people keep most of a 50-message day");
    await s.deliver({ from: "third@other.example.test" });
    assert.equal(s.sent.length, 1);
    assert.equal(
      (await s.markers()).filter((row) => row.reason === "skipped_daily_limit").length,
      1,
    );
    // The cap is part of the claim: two arrivals racing for the last place get one reply.
    await s.db.delete(mailAutoReply);
    await earlier(AUTO_REPLY_DAILY_LIMIT - 1);
    const racing = [];
    for (const name of ["race-a", "race-b"]) {
      const id = crypto.randomUUID();
      await s.db.insert(mail).values({
        id,
        organizationId: s.box.organizationId,
        mailboxId: s.box.id,
        from: `${name}@other.example.test`,
        to: s.box.address,
        subject: "Racing",
        text: "Body",
        source: "inbound",
        senderDmarc: "pass",
        headersKnown: true,
        receivedAt: new Date().toISOString(),
      });
      await s.db.insert(mailAutoReply).values({
        id: crypto.randomUUID(),
        organizationId: s.box.organizationId,
        mailboxId: s.box.id,
        senderKey: name,
        mailId: id,
        settingRevision: 1,
        state: "pending",
        createdAt: Date.now(),
      });
      racing.push(id);
    }
    const outcomes = await Promise.all(
      racing.map((id) => sendAutoReply(s.t.env, s.box.organizationId, id, { sender: s.sender })),
    );
    assert.deepEqual([...outcomes].sort(), ["sent", "skipped_daily_limit"]);
    assert.equal(s.sent.length, 2);
    await s.db.delete(mailAutoReply);

    // The member left the workspace: their rule records and sends nothing.
    await s.db.delete(member).where(eq(member.id, s.membership.id));
    await s.deliver({ from: "fourth@other.example.test" });
    assert.equal(s.sent.length, 2);
    assert.equal((await s.drafts()).length, 0);
    assert.equal((await s.markers()).length, 0);
  } finally {
    await s.t.dispose();
  }
});

test("an unconfirmed send is left for review and never repeated; imported mail asks for no reply", async () => {
  const s = await setup();
  try {
    await s.configure();
    const failing = {
      provider: "test",
      async send() {
        throw new Error("provider unavailable");
      },
    };
    // A candidate whose send reaches a failing provider.
    const pendingOnly = await s.deliver();
    assert.equal(s.sent.length, 1);
    await s.db.delete(mailAutoReply);
    await s.db.insert(mailAutoReply).values({
      id: crypto.randomUUID(),
      organizationId: s.box.organizationId,
      mailboxId: s.box.id,
      senderKey: "pending-sender",
      mailId: pendingOnly.mailId,
      settingRevision: 1,
      state: "pending",
      createdAt: Date.now(),
    });
    assert.equal(
      await sendAutoReply(s.t.env, s.box.organizationId, pendingOnly.mailId, { sender: failing }),
      "uncertain",
    );
    const [marker] = await s.markers();
    assert.equal(marker!.state, "sent");
    assert.equal(marker!.reason, "uncertain");
    const [unknown] = await s.db
      .select()
      .from(mailSendAttempt)
      .where(eq(mailSendAttempt.id, marker!.id));
    assert.equal(unknown!.state, "unknown");
    const [draft] = await s.db.select().from(mail).where(eq(mail.id, marker!.replyMailId!));
    assert.equal(draft!.folder, "drafts");
    assert.equal(draft!.deliveryState, "uncertain");
    // Running the job again sends nothing: the row is no longer pending.
    assert.equal(
      await sendAutoReply(s.t.env, s.box.organizationId, pendingOnly.mailId, { sender: s.sender }),
      "none",
    );
    assert.equal(s.sent.length, 1);

    // An imported message, even one that looks like live mail, has no candidate.
    await s.db.delete(mailAutoReply);
    const importedId = crypto.randomUUID();
    await s.db.insert(mail).values({
      id: importedId,
      organizationId: s.box.organizationId,
      mailboxId: s.box.id,
      from: "import@other.example.test",
      to: s.box.address,
      subject: "Old mail",
      text: "From an archive.",
      source: "import",
      senderDmarc: "unknown",
      receivedAt: new Date().toISOString(),
    });
    assert.equal(
      await sendAutoReply(s.t.env, s.box.organizationId, importedId, { sender: s.sender }),
      "none",
    );
    // Even a forged candidate row cannot make an import answer.
    await s.db.insert(mailAutoReply).values({
      id: crypto.randomUUID(),
      organizationId: s.box.organizationId,
      mailboxId: s.box.id,
      senderKey: "forged",
      mailId: importedId,
      settingRevision: 1,
      state: "pending",
      createdAt: Date.now(),
    });
    assert.equal(
      await sendAutoReply(s.t.env, s.box.organizationId, importedId, { sender: s.sender }),
      "skipped_changed",
    );
    assert.equal(s.sent.length, 1);
  } finally {
    await s.t.dispose();
  }
});

test("a From that hides a second address is never answered, and the send path takes one recipient only", async () => {
  // Only one strict address counts.
  assert.equal(replyAddress("Friend@Remote.Example.Test"), "friend@remote.example.test");
  for (const hostile of [
    "victim@target.example,a@attacker.example",
    "victim@target.example;a@attacker.example",
    "victim@target.example a@attacker.example",
    "<a@attacker.example>",
    '"a"@attacker.example',
    "a@b@attacker.example",
    "a@attacker.example\r\nBcc: victim@target.example",
    "a(comment)@attacker.example",
    " a@attacker.example",
    "a@",
    "@attacker.example",
    `${"a".repeat(320)}@attacker.example`,
  ])
    assert.equal(replyAddress(hostile), null, hostile);
  // The echoed subject cannot carry header or control characters and is capped.
  assert.equal(
    echoedSubject("Hello\r\nBcc: x@y.example\u0000  there"),
    "Auto: Hello Bcc: x@y.example there",
  );
  assert.equal(echoedSubject(" \r\n "), "Auto: your message");
  assert.equal(echoedSubject("x".repeat(5000)).length, "Auto: ".length + 200);

  const s = await setup();
  try {
    await s.configure();
    // postal-mime reads this as one address; its last domain is the one DMARC passes.
    const hostile = await s.deliver({
      from: "victim@target.example.test,a@attacker.example.test",
      rawFrom: "<victim@target.example.test,a@attacker.example.test>",
      verifiedDomain: "attacker.example.test",
      envelopeFrom: "a@attacker.example.test",
    });
    assert.equal(s.sent.length, 0);
    assert.equal((await s.markers()).length, 0);
    assert.equal((await s.drafts()).length, 0);
    const [stored] = await s.db.select().from(mail).where(eq(mail.id, hostile.mailId));
    assert.ok(stored!.from.includes(","), "the fixture really stored the combined address");
    assert.ok(
      s.t.logs.some(
        (record) =>
          record.event === "mail.auto_reply" &&
          record.mailId === hostile.mailId &&
          record.outcome === "skipped_unverified_sender",
      ),
    );
    // Even a candidate row forged for that message is refused before any draft.
    await s.db.update(mail).set({ senderDmarc: "pass" }).where(eq(mail.id, hostile.mailId));
    await s.db.insert(mailAutoReply).values({
      id: crypto.randomUUID(),
      organizationId: s.box.organizationId,
      mailboxId: s.box.id,
      senderKey: "forged",
      mailId: hostile.mailId,
      settingRevision: 1,
      state: "pending",
      createdAt: Date.now(),
    });
    assert.equal(
      await sendAutoReply(s.t.env, s.box.organizationId, hostile.mailId, { sender: s.sender }),
      "skipped_changed",
    );
    assert.equal(s.sent.length, 0);

    // The send path itself refuses a draft that names anyone but the one recipient.
    const draftId = crypto.randomUUID();
    await s.db.insert(mail).values({
      id: draftId,
      organizationId: s.box.organizationId,
      mailboxId: s.box.id,
      from: s.box.address,
      to: "victim@target.example.test, a@attacker.example.test",
      headerTo: ["victim@target.example.test", "a@attacker.example.test"],
      headersKnown: true,
      subject: "Away",
      text: "Away",
      folder: "drafts",
      originFolder: "drafts",
      unread: false,
      receivedAt: new Date().toISOString(),
    });
    await assert.rejects(
      sendOwnedDraft(
        s.t.env,
        s.db,
        s.box.organizationId,
        draftId,
        { id: s.membership.userId, emailVerified: true },
        s.sender,
        { intentId: crypto.randomUUID(), revision: 0 },
        { onlyRecipient: "a@attacker.example.test" },
      ),
      /exactly one recipient/,
    );
    assert.equal(s.sent.length, 0);
    // A mixed-case From is answered at its lower-cased address, once.
    await s.deliver({
      from: "Mixed.Case@Remote.Example.Test",
      verifiedDomain: "remote.example.test",
    });
    assert.deepEqual(s.sent.at(-1)?.toRecipients, ["mixed.case@remote.example.test"]);
    await s.deliver({ from: "mixed.case@remote.example.test" });
    assert.equal(s.sent.length, 1);
  } finally {
    await s.t.dispose();
  }
});

test("a candidate whose arrival never settles is skipped, and a lost one stops holding the sender's place", async () => {
  const s = await setup();
  try {
    await s.configure();
    // Categorisation fails and the arrival fails open: no verdict, so no reply,
    // and the candidate is settled instead of waiting four days.
    s.t.env.AI = {
      async run() {
        throw new Error("model unavailable");
      },
    } as unknown as NonNullable<AppBindings["AI"]>;
    await s.deliver();
    assert.equal(s.sent.length, 0);
    assert.deepEqual(
      (await s.markers()).map((row) => [row.state, row.reason]),
      [["skipped", "skipped_unsettled"]],
    );
    // The next message from that sender is answered.
    s.t.env.AI = undefined;
    await s.deliver();
    assert.equal(s.sent.length, 1);
    await s.db.delete(mailAutoReply);

    // A job that dead-letters settles its candidate too.
    const pending = async (senderKey: string, createdAt = Date.now()) => {
      const id = crypto.randomUUID();
      await s.db.insert(mail).values({
        id,
        organizationId: s.box.organizationId,
        mailboxId: s.box.id,
        from: SENDER,
        to: s.box.address,
        subject: "Waiting",
        text: "Body",
        source: "inbound",
        senderDmarc: "pass",
        headersKnown: true,
        receivedAt: new Date().toISOString(),
      });
      await s.db.insert(mailAutoReply).values({
        id: crypto.randomUUID(),
        organizationId: s.box.organizationId,
        mailboxId: s.box.id,
        senderKey,
        mailId: id,
        settingRevision: 1,
        state: "pending",
        createdAt,
      });
      return id;
    };
    const dead = await pending("dead");
    let acked = 0;
    await consumeDeadMailJobs(
      {
        queue: "dlq",
        messages: [
          {
            id: "1",
            timestamp: new Date(),
            attempts: 6,
            body: {
              kind: "inbound",
              organizationId: s.box.organizationId,
              mailId: dead,
              extractionIds: [],
              awaitingCategory: false,
            },
            ack: () => void acked++,
            retry: () => {},
          },
        ],
        ackAll: () => {},
        retryAll: () => {},
      } as unknown as MessageBatch<unknown>,
      s.t.log,
      s.t.env,
    );
    assert.equal(acked, 1);
    assert.deepEqual(
      (await s.markers()).map((row) => [row.state, row.reason]),
      [["skipped", "skipped_dead_lettered"]],
    );
    await s.db.delete(mailAutoReply);

    // A candidate its job lost: after an hour the same sender's next message
    // takes its place, and the nightly sweep settles any that remain.
    await s.deliver();
    assert.equal(s.sent.length, 2);
    const [answered] = await s.markers();
    await s.db
      .update(mailAutoReply)
      .set({ state: "pending", reason: null, createdAt: Date.now() - AUTO_REPLY_PENDING_MS - 1 })
      .where(eq(mailAutoReply.id, answered!.id));
    await s.deliver();
    assert.equal(s.sent.length, 3, "a stale pending row no longer silences the sender");
    await pending("stale", Date.now() - AUTO_REPLY_PENDING_MS - 1);
    await pending("fresh");
    await sweepAutoReplies(s.t.env);
    assert.deepEqual(
      (await s.markers())
        .filter((row) => row.senderKey === "stale" || row.senderKey === "fresh")
        .map((row) => [row.senderKey, row.state, row.reason])
        .sort(),
      [
        ["fresh", "pending", null],
        ["stale", "skipped", "skipped_expired"],
      ],
    );
  } finally {
    await s.t.dispose();
  }
});

test("a reply draft that was not sent keeps its automatic headers and is removed with its marker", async () => {
  const s = await setup();
  try {
    await s.configure();
    const failing = {
      provider: "test",
      async send() {
        throw new Error("provider unavailable");
      },
    };
    const arrival = await s.deliver();
    assert.equal(s.sent.length, 1);
    await s.db.delete(mailAutoReply);
    await s.db.insert(mailAutoReply).values({
      id: crypto.randomUUID(),
      organizationId: s.box.organizationId,
      mailboxId: s.box.id,
      senderKey: "uncertain",
      mailId: arrival.mailId,
      settingRevision: 1,
      state: "pending",
      createdAt: Date.now(),
    });
    assert.equal(
      await sendAutoReply(s.t.env, s.box.organizationId, arrival.mailId, { sender: failing }),
      "uncertain",
    );
    const [marker] = await s.markers();
    assert.ok(marker!.replyMailId);
    // A person reviews the unconfirmed send as not delivered: the draft is idle again.
    await s.db
      .update(mailSendAttempt)
      .set({ state: "not_accepted" })
      .where(eq(mailSendAttempt.id, marker!.id));
    await s.db
      .update(mail)
      .set({ deliveryState: "idle", activeSendAttemptId: null })
      .where(eq(mail.id, marker!.replyMailId!));
    const [idle] = await s.db.select().from(mail).where(eq(mail.id, marker!.replyMailId!));
    // Sending it by hand still says it is an automatic reply.
    await sendOwnedDraft(
      s.t.env,
      s.db,
      s.box.organizationId,
      idle!.id,
      { id: s.membership.userId, emailVerified: true },
      s.sender,
      { intentId: crypto.randomUUID(), revision: idle!.sendRevision },
    );
    assert.equal(s.sent.length, 2);
    assert.equal(s.sent[1]!.headers?.["Auto-Submitted"], "auto-replied");
    assert.equal(s.sent[1]!.headers?.["X-Auto-Response-Suppress"], "All");
    // An ordinary draft never gets those headers.
    const plain = crypto.randomUUID();
    await s.db.insert(mail).values({
      id: plain,
      organizationId: s.box.organizationId,
      mailboxId: s.box.id,
      from: s.box.address,
      to: "someone@other.example.test",
      headerTo: ["someone@other.example.test"],
      headersKnown: true,
      subject: "By hand",
      text: "Hello",
      folder: "drafts",
      originFolder: "drafts",
      unread: false,
      receivedAt: new Date().toISOString(),
    });
    await sendOwnedDraft(
      s.t.env,
      s.db,
      s.box.organizationId,
      plain,
      { id: s.membership.userId, emailVerified: true },
      s.sender,
      { intentId: crypto.randomUUID(), revision: 0 },
    );
    assert.equal(s.sent[2]!.headers?.["Auto-Submitted"], undefined);

    // One left idle in Drafts when its marker expires goes with the marker.
    await s.db.delete(mailAutoReply);
    const leftover = crypto.randomUUID();
    await s.db.insert(mail).values({
      id: leftover,
      organizationId: s.box.organizationId,
      mailboxId: s.box.id,
      from: s.box.address,
      to: SENDER,
      headerTo: [SENDER],
      headersKnown: true,
      subject: "Away this week",
      text: "Away",
      folder: "drafts",
      originFolder: "drafts",
      unread: false,
      receivedAt: new Date().toISOString(),
    });
    await s.db.insert(mailAutoReply).values({
      id: crypto.randomUUID(),
      organizationId: s.box.organizationId,
      mailboxId: s.box.id,
      senderKey: "leftover",
      mailId: arrival.mailId,
      replyMailId: leftover,
      settingRevision: 1,
      state: "replying",
      reason: "failed",
      createdAt: Date.now() - AUTO_REPLY_WINDOW_MS - 1,
    });
    assert.deepEqual(await sweepAutoReplies(s.t.env), { markers: 1, drafts: 1 });
    assert.equal((await s.db.select().from(mail).where(eq(mail.id, leftover))).length, 0);
    assert.equal((await s.db.select().from(mail).where(eq(mail.id, plain))).length, 1);
  } finally {
    await s.t.dispose();
  }
});
