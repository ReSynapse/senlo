import assert from "node:assert/strict";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { finishFixtureSetup } from "../support/fixture-setup.ts";
import { createDb } from "../../src/worker/db/client.ts";
import {
  category,
  forwardDelivery,
  forwardDestination,
  forwardRule,
  mail,
  mailClassificationBudget,
  mailbox,
  mailSenderRule,
  member,
} from "../../src/worker/db/schema/index.ts";
import { forwardConditionsSchema } from "../../src/core/contracts/mail-forwarding.ts";
import { setMailSpam } from "../../src/core/contracts/mail-spam.ts";
import { receiveInbound } from "../../src/worker/inbound.ts";
import { setSpamVerdict } from "../../src/worker/mail-spam.ts";
import {
  categoriseIncoming,
  cloudflareDmarc,
  DAILY_CLASSIFICATION_BUDGET,
  SENDER_FLOOD_LIMIT,
} from "../../src/worker/mail-spam-filter.ts";
import type { AppBindings } from "../../src/worker/env.ts";
import { createLogger, type LogFields } from "../../src/worker/observability/log.ts";

const encoder = new TextEncoder();
const CF_PASS =
  "Authentication-Results: mx.cloudflare.net; spf=pass smtp.mailfrom=remote.example.test; dkim=pass header.d=remote.example.test; dmarc=pass header.from=remote.example.test";
const CF_FAIL =
  "Authentication-Results: mx.cloudflare.net; spf=pass smtp.mailfrom=bulk.example.test; dkim=none; dmarc=fail (p=none) header.from=remote.example.test";

// Cloudflare's receiving hop; its Authentication-Results sits above it (ADR 0165).
const CF_HOP =
  "Received: from mail.remote.example.test (mail.remote.example.test [192.0.2.10]) by mx.cloudflare.net (Postfix) with ESMTPS id 4Xyz; Sat, 31 Oct 2026 10:00:00 +0000";

type Call = { model: string; questions: string[] };
type Reply = { spam?: number; category?: string } | "malformed";

async function setup() {
  const t = await createTestApp();
  return finishFixtureSetup(t, async () => {
    const owner = await t.signUp("spam-filter-owner@example.test");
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
    assert.ok(membership);
    const invoices = (
      await db.select().from(category).where(eq(category.organizationId, box.organizationId))
    ).find((row) => row.name === "Invoices");
    assert.ok(invoices);
    const calls: Call[] = [];
    const logs: LogFields[] = [];
    const log = createLogger({}, { sink: (_, record) => logs.push(record) });
    let reply: Reply = { spam: 0.01, category: invoices.id },
      duringInference: () => Promise<void> = async () => {};
    t.env.AI = {
      async run(model: string, input: { questions: Record<string, unknown> }) {
        calls.push({ model, questions: Object.keys(input.questions).sort() });
        await duringInference();
        if (reply === "malformed") return { answers: { spam: { choice: "spam" } } };
        return {
          answers: {
            ...(reply.category
              ? {
                  category: {
                    choice: reply.category,
                    probabilities: { [reply.category]: 0.95 },
                  },
                }
              : {}),
            ...(reply.spam === undefined
              ? {}
              : {
                  spam: {
                    choice: reply.spam >= 0.5 ? "spam" : "not_spam",
                    probabilities:
                      reply.spam >= 0.5 ? { spam: reply.spam } : { not_spam: 1 - reply.spam },
                  },
                }),
          },
        };
      },
    } as unknown as NonNullable<AppBindings["AI"]>;
    async function deliver(options: { headers?: string[]; from?: string; subject?: string } = {}) {
      const from = options.from ?? "offers@remote.example.test";
      const bytes = encoder.encode(
        [
          ...(options.headers ?? []),
          `From: Remote <${from}>`,
          `To: ${box!.address}`,
          `Subject: ${options.subject ?? "Claim your prize"}`,
          `Message-ID: <${crypto.randomUUID()}@remote.example.test>`,
          "Content-Type: text/plain; charset=utf-8",
          "",
          "Synthetic message body for spam filter tests.",
          "",
        ].join("\r\n"),
      );
      const pending: Promise<unknown>[] = [];
      const receipt = await receiveInbound(
        {
          from,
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
        { dispatchForwarding: false, log },
      );
      await Promise.all(pending);
      assert.ok(receipt);
      return receipt;
    }
    const read = async (id: string) =>
      (await db.select().from(mail).where(eq(mail.id, id)).limit(1))[0]!;
    return {
      t,
      db,
      box,
      owner,
      membership,
      invoices,
      calls,
      logs,
      deliver,
      read,
      reply(next: Reply) {
        reply = next;
      },
      duringInference(action: () => Promise<void>) {
        duringInference = action;
      },
    };
  });
}

test("only the first Authentication-Results header from Cloudflare's hop counts", () => {
  const h = (...lines: string[]) =>
    lines.map((line) => {
      const at = line.indexOf(":");
      return { key: line.slice(0, at).toLowerCase(), value: line.slice(at + 1).trim() };
    });
  const from = "From: a@remote.example.test";
  assert.equal(cloudflareDmarc(h(CF_PASS, CF_HOP, from), "a@remote.example.test"), "pass");
  assert.equal(cloudflareDmarc(h(CF_FAIL, CF_HOP, from), "a@remote.example.test"), "fail");
  assert.equal(
    cloudflareDmarc(
      h("Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass", CF_HOP, from),
      "a@remote.example.test",
    ),
    "unknown",
    "a pass must name the From domain it was evaluated for",
  );
  assert.equal(
    cloudflareDmarc(
      h("Authentication-Results: mx.cloudflare.net; spf=none; dkim=pass; dmarc=none", CF_HOP, from),
      "a@remote.example.test",
    ),
    "none",
  );
  // A sender-supplied copy below Cloudflare's own never upgrades the verdict.
  assert.equal(
    cloudflareDmarc(h(CF_FAIL, CF_PASS, CF_HOP, from), "a@remote.example.test"),
    "fail",
    "later copies are ignored",
  );
  assert.equal(
    cloudflareDmarc(
      h("Authentication-Results: mx.attacker.test; dmarc=pass", CF_PASS, CF_HOP, from),
      "a@remote.example.test",
    ),
    "unknown",
    "a first header from another authserv-id is not trusted",
  );
  assert.equal(cloudflareDmarc(h(from), "a@remote.example.test"), "unknown");
  assert.equal(
    cloudflareDmarc(h(CF_PASS, CF_HOP, from), "a@elsewhere.example.test"),
    "unknown",
    "header.from must match the stored From domain",
  );
  assert.equal(
    cloudflareDmarc(
      h(CF_PASS, CF_HOP, from, "From: b@remote.example.test"),
      "a@remote.example.test",
    ),
    "unknown",
    "two From headers are ambiguous",
  );
  assert.equal(
    cloudflareDmarc(
      h(
        "Authentication-Results: mx.cloudflare.net; spf=pass (mx.cloudflare.net: dmarc=fail; x) smtp.mailfrom=x; dmarc=pass header.from=remote.example.test",
        CF_HOP,
        from,
      ),
      "a@remote.example.test",
    ),
    "pass",
    "comments cannot inject results",
  );
});

test("an Authentication-Results header below or without Cloudflare's hop is sender content", () => {
  const h = (...lines: string[]) =>
    lines.map((line) => {
      const at = line.indexOf(":");
      return { key: line.slice(0, at).toLowerCase(), value: line.slice(at + 1).trim() };
    });
  const from = "From: a@remote.example.test",
    address = "a@remote.example.test";
  // Cloudflare added its hop but no result: the sender's forged pass sits below.
  assert.equal(cloudflareDmarc(h(CF_HOP, CF_PASS, from), address), "unknown");
  assert.equal(
    cloudflareDmarc(h("Received-SPF: pass", CF_HOP, "DKIM-Signature: v=1", CF_PASS, from), address),
    "unknown",
  );
  // No receiving hop at all: nothing in the message can be told apart from sender text.
  assert.equal(cloudflareDmarc(h(CF_PASS, from), address), "unknown");
  // A topmost hop that is not Cloudflare's does not vouch for the header above it.
  assert.equal(
    cloudflareDmarc(
      h(CF_PASS, "Received: from x by mx.cloudflare.net.attacker.test; Sat, 31 Oct 2026", from),
      address,
    ),
    "unknown",
  );
  assert.equal(
    cloudflareDmarc(
      h(CF_PASS, "Received: from mx.cloudflare.net by mail.attacker.test", from),
      address,
    ),
    "unknown",
  );
  // Other Cloudflare-prepended trace fields above the result are fine.
  assert.equal(
    cloudflareDmarc(
      h("ARC-Seal: i=1; cv=none", "Received-SPF: pass", CF_PASS, CF_HOP, from),
      address,
    ),
    "pass",
  );
});

// The layout Email Routing really writes (2026-11-11, all stored originals): its hop on
// top, then its ARC set and Received-SPF, then its results. A forwarder's own ARC set
// follows as sender content.
const ROUTED_HOP =
  "Received: from mail.forwarder.example.test (192.0.2.20) by cloudflare-email.net (cloudflare) id abc for <x@example.test>; Tue, 10 Nov 2026 21:11:08 +0000";
const cloudflareTrace = (instance: number) => [
  ROUTED_HOP,
  `ARC-Seal: i=${instance}; a=rsa-sha256; s=cf2024-1; d=cloudflare-email.net; cv=pass; b=sig`,
  `ARC-Message-Signature: i=${instance}; a=rsa-sha256; d=cloudflare-email.net; b=sig`,
  `ARC-Authentication-Results: i=${instance}; mx.cloudflare.net; dmarc=pass`,
  "Received-SPF: pass (mx.cloudflare.net: domain designates 192.0.2.20 as permitted sender)",
];
const ROUTED_PASS =
  "Authentication-Results: mx.cloudflare.net; dkim=pass header.i=@remote.example.test; dmarc=pass header.from=remote.example.test policy.dmarc=quarantine; spf=pass (mx.cloudflare.net: ok) smtp.helo=mail.forwarder.example.test; arc=pass";
const ROUTED_BROKEN =
  "Authentication-Results: mx.cloudflare.net; dkim=fail header.i=@remote.example.test; dmarc=fail header.from=remote.example.test policy.dmarc=quarantine; spf=pass (mx.cloudflare.net: ok); arc=pass";
const forwarderSet = (sealer: string, result = "dmarc=pass (p=none dis=none)") => [
  `ARC-Seal: i=1; a=rsa-sha256; t=1; cv=none; d=${sealer}; s=key; b=sig`,
  `ARC-Message-Signature: i=1; a=rsa-sha256; d=${sealer}; b=sig`,
  `ARC-Authentication-Results: i=1; mail.forwarder.example.test; ${result} header.from=remote.example.test; spf=pass smtp.mailfrom=remote.example.test`,
];

test("Cloudflare's results are read below its hop, and a trusted forwarder's sealed pass counts", () => {
  const h = (...lines: string[]) =>
    lines.map((line) => {
      const at = line.indexOf(":");
      return { key: line.slice(0, at).toLowerCase(), value: line.slice(at + 1).trim() };
    });
  const from = "From: a@remote.example.test",
    address = "a@remote.example.test";
  const check = (...lines: string[]) => cloudflareDmarc(h(...lines, from), address);
  assert.equal(check(...cloudflareTrace(1), ROUTED_PASS), "pass");
  assert.equal(check(...cloudflareTrace(1), ROUTED_BROKEN), "fail");
  // Forwarding broke the sender's signature; the forwarder had verified it and
  // Cloudflare validated the forwarder's seal.
  const forwarded = (...rest: string[]) => check(...cloudflareTrace(2), ROUTED_BROKEN, ...rest);
  assert.equal(forwarded(...forwarderSet("forward.protonmail.ch")), "pass");
  assert.equal(forwarded(...forwarderSet("google.com")), "pass");
  // Anyone can seal: only named forwarders count, by the seal's signed domain.
  assert.equal(forwarded(...forwarderSet("forwarder.attacker.test")), "fail");
  assert.equal(forwarded(...forwarderSet("notprotonmail.ch")), "fail");
  assert.equal(forwarded(...forwarderSet("protonmail.ch.attacker.test")), "fail");
  // The forwarder's own failure, or a result for another From domain, changes nothing.
  assert.equal(forwarded(...forwarderSet("forward.protonmail.ch", "dmarc=fail")), "fail");
  assert.equal(
    cloudflareDmarc(
      h(
        ...cloudflareTrace(2),
        ROUTED_BROKEN,
        ...forwarderSet("forward.protonmail.ch"),
        "From: a@elsewhere.example.test",
      ),
      "a@elsewhere.example.test",
    ),
    "fail",
  );
  // Without Cloudflare's own arc=pass the forwarder's text is unverified.
  assert.equal(
    check(
      ...cloudflareTrace(2),
      ROUTED_BROKEN.replace("arc=pass", "arc=fail (invalid ARC cv)"),
      ...forwarderSet("forward.protonmail.ch"),
    ),
    "fail",
  );
  // Two sets claiming the same instance are ambiguous.
  assert.equal(
    forwarded(...forwarderSet("forward.protonmail.ch"), ...forwarderSet("forward.protonmail.ch")),
    "fail",
  );
  // A set that is not the one just before Cloudflare's does not vouch for the message.
  assert.equal(
    check(...cloudflareTrace(3), ROUTED_BROKEN, ...forwarderSet("forward.protonmail.ch")),
    "fail",
  );
  // A sender-written results header after Cloudflare's own is ignored.
  assert.equal(
    check(...cloudflareTrace(1), ROUTED_BROKEN, CF_PASS),
    "fail",
    "later copies are ignored",
  );
  // The seal's domain is read as a verifier reads it: a look-alike tag name, a repeated
  // tag or whitespace inside the value must not name a trusted forwarder.
  const sealedBy = (seal: string) =>
    forwarded(
      `ARC-Seal: i=1; a=rsa-sha256; cv=none; ${seal}; s=key; b=sig`,
      ...forwarderSet("forward.protonmail.ch").slice(1),
    );
  assert.equal(sealedBy("d=forward.protonmail.ch"), "pass");
  assert.equal(sealedBy("D=google.com; d=attacker.test"), "fail");
  assert.equal(sealedBy("d=google.com; d=attacker.test"), "fail");
  assert.equal(sealedBy("d=google.com .attacker.test"), "fail");
  assert.equal(sealedBy("cd=google.com; d=attacker.test"), "fail");
  // Cloudflare's own seal must be its own and say the chain it received was valid.
  const cloudflareSeal = (seal: string, results = ROUTED_BROKEN) =>
    check(
      ROUTED_HOP,
      `ARC-Seal: i=2; a=rsa-sha256; s=cf2024-1; ${seal}; b=sig`,
      ...cloudflareTrace(2).slice(2),
      results,
      ...forwarderSet("forward.protonmail.ch"),
    );
  assert.equal(cloudflareSeal("d=cloudflare-email.net; cv=pass"), "pass");
  assert.equal(cloudflareSeal("d=cloudflare-email.net; cv=fail"), "fail");
  assert.equal(cloudflareSeal("d=attacker.test; cv=pass"), "fail");
  assert.equal(
    cloudflareSeal(
      "d=cloudflare-email.net; cv=pass",
      ROUTED_BROKEN.replace("arc=pass", "arc=fail (invalid ARC cv); arc=pass"),
    ),
    "fail",
    "two arc results are ambiguous",
  );
  // A forwarder's header with two dmarc results, or with quoted text that can carry
  // one, is not read.
  assert.equal(
    forwarded(
      ...forwarderSet("google.com", "dmarc=pass header.from=remote.example.test; dmarc=fail"),
    ),
    "fail",
  );
  assert.equal(
    forwarded(
      ...forwarderSet("google.com").slice(0, 2),
      'ARC-Authentication-Results: i=1; mx.google.com; spf=pass smtp.mailfrom="a; dmarc=pass header.from=remote.example.test; x"@attacker.test; dmarc=fail header.from=remote.example.test',
    ),
    "fail",
  );
  // No results from Cloudflare for the domain, and a trusted forwarder's pass.
  assert.equal(
    check(
      ...cloudflareTrace(2),
      ROUTED_BROKEN.replace("dmarc=fail", "dmarc=none"),
      ...forwarderSet("google.com"),
    ),
    "pass",
  );
});

test("one model call answers category and spam; a confident spam answer quarantines the copy and its forwarding", async () => {
  const f = await setup();
  try {
    const now = Date.now(),
      destinationId = crypto.randomUUID();
    await f.db.insert(forwardDestination).values({
      id: destinationId,
      organizationId: f.box.organizationId,
      address: "accounting@external.example.test",
      state: "verified",
      revision: 1,
      expiresAt: now,
      sentAt: now,
      verifiedAt: now,
      createdAt: now,
    });
    await f.db.insert(forwardRule).values({
      id: crypto.randomUUID(),
      organizationId: f.box.organizationId,
      mailboxId: f.box.id,
      destinationId,
      name: "Invoices to accounting",
      enabled: true,
      conditions: forwardConditionsSchema.parse({}),
      categoryId: f.invoices.id,
      invoiceCondition: { comparison: "gt", amountMinor: 10000, currency: "EUR", mode: "review" },
      createdAt: now,
    });
    f.reply({ spam: 0.97, category: f.invoices.id });
    const receipt = await f.deliver();
    assert.equal(f.calls.length, 1, "categorisation and spam share one inference");
    assert.equal(f.calls[0]!.model, "@cf/cloudflare/clef-flash");
    assert.deepEqual(f.calls[0]!.questions, ["category", "new_category", "spam"]);
    const row = await f.read(receipt.mailId);
    assert.equal(row.folder, "spam");
    assert.equal(row.spamVerdict, "spam");
    assert.equal(row.spamSource, "automatic");
    assert.equal(row.spamRevision, 1);
    assert.ok(row.spamClassifiedAt);
    assert.ok(
      f.logs.some(
        (record) => record.event === "mail.categorised" && record.outcome === "spam_model",
      ),
    );
    const copies = await f.db
      .select()
      .from(forwardDelivery)
      .where(eq(forwardDelivery.mailId, receipt.mailId));
    assert.equal(copies.length, 1);
    assert.equal(copies[0]!.state, "cancelled");
    assert.equal(copies[0]!.reason, "spam_quarantine");
    assert.equal(copies[0]!.spamBlocked, true);
    const extraction = await f.t.env.DB.prepare(
      "SELECT state FROM mail_extraction WHERE mail_id = ?",
    )
      .bind(receipt.mailId)
      .all<{ state: string }>();
    assert.ok(
      extraction.results.every((job) => job.state !== "ready"),
      "spam never runs or publishes extraction",
    );
    assert.equal(f.calls.length, 1, "no extraction inference ran for spam");
    // The owner restores it; the forwarding fence stays.
    const response = await f.t.request(`/api/mail/${receipt.mailId}/spam`, {
      method: "POST",
      cookie: f.owner.cookie,
      body: JSON.stringify({ verdict: "not_spam", revision: row.spamRevision }),
    });
    assert.equal(response.status, 200);
    const body = setMailSpam.response.parse(await response.json());
    assert.equal(body.message.folder, "inbox");
    assert.equal(body.senderRule, null, "an unauthenticated sender is not remembered");
    const [copy] = await f.db
      .select()
      .from(forwardDelivery)
      .where(eq(forwardDelivery.mailId, receipt.mailId));
    assert.equal(copy!.state, "cancelled");
    assert.equal(copy!.spamBlocked, true);
    assert.deepEqual(await f.db.select().from(mailSenderRule), []);
  } finally {
    await f.t.dispose();
  }
});

test("uncertain, malformed or missing spam answers stay in Inbox; a DMARC failure keeps the same bar", async () => {
  const f = await setup();
  try {
    f.reply({ spam: 0.8 });
    const uncertain = await f.deliver();
    assert.equal((await f.read(uncertain.mailId)).folder, "inbox");
    assert.equal((await f.read(uncertain.mailId)).spamVerdict, "unknown");
    f.reply("malformed");
    const malformed = await f.deliver();
    assert.equal((await f.read(malformed.mailId)).folder, "inbox");
    f.reply({ category: f.invoices.id });
    const missing = await f.deliver();
    assert.equal((await f.read(missing.mailId)).folder, "inbox");
    assert.equal((await f.read(missing.mailId)).categoryId, f.invoices.id);
    // Sender-supplied results never count; Cloudflare's first header does.
    f.reply({ spam: 0.8 });
    const forged = await f.deliver({
      headers: ["Authentication-Results: mx.attacker.test; dmarc=fail"],
    });
    assert.equal((await f.read(forged.mailId)).senderDmarc, "unknown");
    assert.equal((await f.read(forged.mailId)).folder, "inbox");
    // A failed check is recorded but does not lower the bar (ADR 0225).
    const borderline = await f.deliver({ headers: [CF_FAIL, CF_HOP] });
    assert.equal((await f.read(borderline.mailId)).senderDmarc, "fail");
    assert.equal((await f.read(borderline.mailId)).folder, "inbox");
    f.reply({ spam: 0.95 });
    const failing = await f.deliver({ headers: [CF_FAIL, CF_HOP] });
    const failed = await f.read(failing.mailId);
    assert.equal(failed.senderDmarc, "fail");
    assert.equal(failed.folder, "spam");
    assert.equal(failed.spamSource, "automatic");
    // An authenticated sender is never filed on the model's answer alone (ADR 0225):
    // text cannot tell a real payment notice from a fake one. The question is still asked.
    f.reply({ spam: 0.99, category: f.invoices.id });
    const before = f.calls.length;
    const verified = await f.deliver({
      from: "billing@remote.example.test",
      headers: [...cloudflareTrace(1), ROUTED_PASS],
    });
    const kept = await f.read(verified.mailId);
    assert.equal(kept.senderDmarc, "pass");
    assert.equal(kept.folder, "inbox");
    assert.equal(kept.spamVerdict, "unknown");
    assert.equal(kept.categoryId, f.invoices.id);
    assert.ok(f.calls.at(-1)!.questions.includes("spam"));
    assert.equal(f.calls.length, before + 1);
    // The same holds when a trusted forwarder verified the sender before relaying.
    const relayed = await f.deliver({
      from: "billing@remote.example.test",
      headers: [...cloudflareTrace(2), ROUTED_BROKEN, ...forwarderSet("forward.protonmail.ch")],
    });
    assert.equal((await f.read(relayed.mailId)).senderDmarc, "pass");
    assert.equal((await f.read(relayed.mailId)).folder, "inbox");
  } finally {
    await f.t.dispose();
  }
});

test("a human move during inference wins over the automatic verdict", async () => {
  const f = await setup();
  try {
    f.reply({ spam: 0.99 });
    let target = "";
    f.duringInference(async () => {
      const [row] = await f.db
        .select()
        .from(mail)
        .where(eq(mail.organizationId, f.box.organizationId))
        .limit(1);
      target = row!.id;
      await f.db.update(mail).set({ folder: "trash" }).where(eq(mail.id, row!.id));
    });
    const receipt = await f.deliver();
    assert.equal(target, receipt.mailId);
    const row = await f.read(receipt.mailId);
    assert.equal(row.folder, "trash");
    assert.equal(row.spamVerdict, "unknown");
    assert.equal(row.spamSource, "none");
  } finally {
    await f.t.dispose();
  }
});

test("the daily workspace budget bounds model calls; mail beyond it stays unclassified in Inbox", async () => {
  const f = await setup();
  try {
    await f.db.insert(mailClassificationBudget).values({
      organizationId: f.box.organizationId,
      day: new Date().toISOString().slice(0, 10),
      used: DAILY_CLASSIFICATION_BUDGET - 1,
    });
    f.reply({ spam: 0.01, category: f.invoices.id });
    const last = await f.deliver();
    assert.equal(f.calls.length, 1);
    assert.equal((await f.read(last.mailId)).categoryId, f.invoices.id);
    f.reply({ spam: 0.99 });
    const over = await f.deliver();
    assert.equal(f.calls.length, 1, "no model call beyond the budget");
    const row = await f.read(over.mailId);
    assert.equal(row.folder, "inbox");
    assert.equal(row.classificationModel, null);
    assert.equal(row.spamVerdict, "unknown");
    const [budget] = await f.db
      .select()
      .from(mailClassificationBudget)
      .where(eq(mailClassificationBudget.organizationId, f.box.organizationId));
    assert.equal(budget!.used, DAILY_CLASSIFICATION_BUDGET);
    // A new UTC day resets the allowance.
    await f.db
      .update(mailClassificationBudget)
      .set({ day: "2000-01-01" })
      .where(eq(mailClassificationBudget.organizationId, f.box.organizationId));
    await f.deliver();
    assert.equal(f.calls.length, 2);
    const [reset] = await f.db
      .select()
      .from(mailClassificationBudget)
      .where(eq(mailClassificationBudget.organizationId, f.box.organizationId));
    assert.equal(reset!.used, 1);
    assert.ok(
      f.logs.some(
        (record) => record.event === "mail.categorised" && record.outcome === "skipped_budget",
      ),
    );
    const serialized = JSON.stringify(f.logs);
    assert.ok(!serialized.includes("offers@remote.example.test"), "logs carry no addresses");
    assert.ok(!serialized.includes("Synthetic message body"), "logs carry no content");
  } finally {
    await f.t.dispose();
  }
});

test("a failed model call returns its budget slot, so a retried message spends one", async () => {
  const f = await setup();
  try {
    const used = async () =>
      (
        await f.db
          .select()
          .from(mailClassificationBudget)
          .where(eq(mailClassificationBudget.organizationId, f.box.organizationId))
      )[0]?.used;
    f.duringInference(async () => {
      throw new Error("model unavailable");
    });
    const failed = await f.deliver();
    assert.equal(f.calls.length, 1);
    assert.equal(await used(), 0);
    await assert.rejects(categoriseIncoming(f.t.env, f.box.organizationId, failed.mailId));
    assert.equal(await used(), 0);
    f.duringInference(async () => {});
    f.reply({ spam: 0.01, category: f.invoices.id });
    const retried = await categoriseIncoming(f.t.env, f.box.organizationId, failed.mailId);
    assert.equal(retried.outcome, "classified");
    assert.equal(f.calls.length, 3);
    assert.equal(await used(), 1);
  } finally {
    await f.t.dispose();
  }
});

test("a flood from one unauthenticated sender goes to Spam without a model call; an authenticated one only skips it", async () => {
  const f = await setup();
  try {
    const seed = async (from: string) => {
      const received = Date.now() - 10 * 60 * 1000;
      for (let index = 0; index < SENDER_FLOOD_LIMIT; index++)
        await f.db.insert(mail).values({
          id: crypto.randomUUID(),
          organizationId: f.box.organizationId,
          mailboxId: f.box.id,
          from,
          to: f.box.address,
          subject: "Earlier",
          text: "Earlier",
          source: "inbound",
          receivedAt: new Date(received + index).toISOString(),
        });
    };
    await seed("offers@remote.example.test");
    f.reply({ spam: 0.01 });
    const flood = await f.deliver();
    assert.equal(f.calls.length, 0);
    const row = await f.read(flood.mailId);
    assert.equal(row.folder, "spam");
    assert.equal(row.spamSource, "automatic");
    await seed("news@remote.example.test");
    const verified = await f.deliver({
      from: "news@remote.example.test",
      headers: [CF_PASS, CF_HOP],
    });
    assert.equal(f.calls.length, 0);
    const kept = await f.read(verified.mailId);
    assert.equal(kept.senderDmarc, "pass");
    assert.equal(kept.folder, "inbox");
    assert.equal(kept.classificationModel, null);
    // A different sender is unaffected.
    await f.deliver({ from: "person@remote.example.test" });
    assert.equal(f.calls.length, 1);
  } finally {
    await f.t.dispose();
  }
});

test("corrections on DMARC-pass mail are remembered for that sender in that workspace only", async () => {
  const f = await setup();
  try {
    f.reply({ spam: 0.01 });
    const first = await f.deliver({ headers: [CF_PASS, CF_HOP] });
    const marked = await setSpamVerdict(
      f.t.env,
      f.box.organizationId,
      f.membership.userId,
      first.mailId,
      { verdict: "spam", revision: 0 },
    );
    assert.equal(marked.senderRule, "block");
    // A blocked, authenticated sender goes straight to Spam without a model call.
    const blocked = await f.deliver({ headers: [CF_PASS, CF_HOP] });
    assert.equal(f.calls.length, 1);
    const blockedRow = await f.read(blocked.mailId);
    assert.equal(blockedRow.folder, "spam");
    assert.equal(blockedRow.spamSource, "automatic");
    // The rule never applies to unauthenticated copies claiming the same From.
    const spoofed = await f.deliver();
    assert.equal(f.calls.length, 2);
    assert.equal((await f.read(spoofed.mailId)).folder, "inbox");
    // Not spam on the automatic copy flips the sender to allowed.
    const restored = await setSpamVerdict(
      f.t.env,
      f.box.organizationId,
      f.membership.userId,
      blocked.mailId,
      { verdict: "not_spam", revision: blockedRow.spamRevision },
    );
    assert.equal(restored.senderRule, "allow");
    assert.equal(restored.message.folder, "inbox");
    f.reply({ spam: 0.99, category: f.invoices.id });
    const allowed = await f.deliver({ headers: [CF_PASS, CF_HOP] });
    assert.deepEqual(
      f.calls.at(-1)!.questions,
      ["category", "new_category"],
      "allowed senders skip the question",
    );
    const allowedRow = await f.read(allowed.mailId);
    assert.equal(allowedRow.folder, "inbox");
    assert.equal(allowedRow.categoryId, f.invoices.id);
    const rules = await f.db
      .select()
      .from(mailSenderRule)
      .where(and(eq(mailSenderRule.organizationId, f.box.organizationId)));
    assert.deepEqual(
      rules.map((rule) => [rule.sender, rule.verdict]),
      [["offers@remote.example.test", "allow"]],
    );
    // Another workspace never sees this rule.
    const other = await f.t.signUp("spam-filter-other@example.test");
    assert.ok(other);
    const otherRules = await f.db
      .select()
      .from(mailSenderRule)
      .where(eq(mailSenderRule.updatedBy, f.membership.userId));
    assert.equal(otherRules.length, 1);
  } finally {
    await f.t.dispose();
  }
});
