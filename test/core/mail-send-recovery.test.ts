import assert from "node:assert/strict";
import { test } from "node:test";
import { signal } from "@preact/signals-core";
import { createApiClient } from "../../src/core/api/client.ts";
import { mailSchema, type Mail } from "../../src/core/contracts/mail.ts";
import type { SendAttempt } from "../../src/core/contracts/mail-send.ts";
import { MailSendRecoveryModel } from "../../src/core/models/mail-send-recovery.ts";

const id = "00000000-0000-4000-8000-000000000001";
function message(): Mail {
  return mailSchema.parse({
    id: "draft",
    mailboxId: "box",
    from: "owner@example.test",
    to: "recipient@example.test",
    cc: "copy@example.test",
    bcc: "private@example.test",
    senderName: "",
    subject: "Retained private draft",
    text: "Retained body",
    folder: "drafts",
    originFolder: "drafts",
    unread: false,
    starred: false,
    categoryId: null,
    confidence: null,
    classificationModel: null,
    receivedAt: "2026-10-16T12:00:00Z",
    replyToId: null,
    isDemo: false,
    deliveryState: "uncertain",
    activeSendAttemptId: id,
    sendRevision: 2,
  });
}
function attempt(): SendAttempt {
  return {
    id,
    mailId: "draft",
    mailboxId: "box",
    origin: "live",
    state: "unknown",
    revision: 1,
    leaseUntil: 100,
    createdAt: 1,
    startedAt: 1,
    updatedAt: 2,
    initiatedBy: "owner",
    reason: "Provider acceptance could not be confirmed.",
    providerMessageId: null,
    rfcMessageId: null,
    acceptanceSource: null,
    reviewOutcome: null,
    reviewedBy: null,
    reviewedAt: null,
    snapshot: {
      from: "owner@example.test",
      to: "recipient@example.test",
      cc: "copy@example.test",
      bcc: "private@example.test",
      subject: "Retained private draft",
      revision: 1,
      payloadHash: "a".repeat(64),
      attachmentRevision: 3,
    },
    canReviewAccepted: true,
    canReviewNotAccepted: true,
  };
}
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
async function settled(model: MailSendRecoveryModel) {
  for (let i = 0; i < 100 && model.busy.peek(); i++)
    await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(model.busy.peek(), false, "model operation settled");
}
function setup(fetcher: typeof fetch, initial = message()) {
  const server = { message: initial };
  const context = signal<string | null>("owner:workspace:owner"),
    selected = signal<Mail | null>(initial),
    manage = signal(true),
    applied: Mail[] = [];
  const model = new MailSendRecoveryModel(
    createApiClient({
      baseUrl: "",
      fetch: (url, init) =>
        String(url) === "/api/mail/draft"
          ? Promise.resolve(json({ message: server.message }))
          : fetcher(url, init),
    }),
    context,
    selected,
    manage,
    () => id,
    (mail) => {
      applied.push(mail);
      selected.value = mail;
    },
  );
  return { model, context, selected, manage, applied, server };
}

test("delivery review requires acknowledgement and keeps exact retained envelope and revision", async () => {
  const calls: { path: string; body: unknown }[] = [];
  const row = attempt();
  const { model, applied } = setup(async (url, init) => {
    calls.push({ path: String(url), body: init?.body ? JSON.parse(String(init.body)) : null });
    if (init?.method === "POST")
      return json({
        attempt: {
          ...row,
          state: "not_accepted",
          revision: 2,
          reviewOutcome: "not_accepted",
          canReviewAccepted: false,
          canReviewNotAccepted: false,
        },
        message: { ...message(), deliveryState: "idle", sendRevision: 3 },
      });
    return json({ attempts: [row], nextCursor: null });
  });
  try {
    await settled(model);
    assert.equal(model.requestReview(row, "not_accepted"), true);
    assert.equal(await model.confirm(), false);
    assert.equal(calls.filter((call) => call.path.endsWith("/review")).length, 0);
    model.acknowledged.value = true;
    assert.equal(await model.confirm(), true);
    assert.deepEqual(calls.find((call) => call.path.endsWith("/review"))?.body, {
      revision: 1,
      outcome: "not_accepted",
    });
    assert.equal(applied.at(-1)?.deliveryState, "idle");
    assert.equal(model.attempts.peek()[0]?.snapshot.bcc, "private@example.test");
    assert.equal(
      calls.some((call) => call.path.endsWith("/send")),
      false,
    );
  } finally {
    model[Symbol.dispose]();
  }
});

test("a lost review receipt blocks further mutations until owned history is refreshed", async () => {
  let reviews = 0,
    row = attempt();
  const { model, server, selected } = setup(async (_url, init) => {
    if (init?.method === "POST") {
      reviews++;
      row = {
        ...row,
        state: "accepted",
        revision: 2,
        acceptanceSource: "operator",
        reviewOutcome: "accepted",
        canReviewAccepted: false,
        canReviewNotAccepted: false,
      };
      server.message = { ...message(), folder: "sent", deliveryState: "sent", sendRevision: 3 };
      throw new TypeError("lost response");
    }
    return json({ attempts: [row], nextCursor: null });
  });
  try {
    await settled(model);
    model.requestReview(row, "accepted");
    model.acknowledged.value = true;
    assert.equal(await model.confirm(), false);
    assert.equal(model.stale.peek(), true);
    assert.equal(model.requestReview(attempt(), "accepted"), false);
    assert.equal(await model.confirm(), false);
    assert.equal(reviews, 1);
    assert.equal(await model.refresh(), true);
    assert.equal(model.stale.peek(), false);
    assert.equal(model.attempts.peek()[0]?.acceptanceSource, "operator");
    assert.equal(selected.peek()?.folder, "sent");
    assert.equal(model.requestReview(attempt(), "accepted"), false);
    assert.equal(reviews, 1);
  } finally {
    model[Symbol.dispose]();
  }
});

test("role and account changes abort private reads and clear acknowledged review state", async () => {
  let release!: (value: Response) => void;
  let heldSignal: AbortSignal | undefined;
  const held = new Promise<Response>((resolve) => {
    release = resolve;
  });
  const { model, context, selected } = setup(async (_url, init) => {
    heldSignal = init?.signal ?? undefined;
    return held;
  });
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    context.value = null;
    selected.value = null;
    assert.equal(heldSignal?.aborted, true);
    release(json({ attempts: [attempt()], nextCursor: null }));
    await settled(model);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(model.attempts.peek(), []);
    assert.equal(model.review.peek(), null);
    assert.equal(model.acknowledged.peek(), false);
    assert.equal(model.status.peek(), "idle");
  } finally {
    release(json({ attempts: [], nextCursor: null }));
    model[Symbol.dispose]();
  }
});

test("the active attempt is fetched outside a bounded history page and foreign rows are rejected", async () => {
  let activeReads = 0;
  const { model } = setup(async (url) => {
    if (String(url).includes("/mail-send-attempts/")) {
      activeReads++;
      return json({ attempt: attempt(), message: message() });
    }
    return json({ attempts: [], nextCursor: "00000000-0000-4000-8000-000000000002" });
  });
  try {
    await settled(model);
    assert.equal(activeReads, 1);
    assert.equal(model.attempts.peek()[0]?.id, id);
    assert.ok(model.nextCursor.peek());
  } finally {
    model[Symbol.dispose]();
  }
  const foreign = setup(async () =>
    json({ attempts: [{ ...attempt(), mailId: "foreign" }], nextCursor: null }),
  );
  try {
    await settled(foreign.model);
    assert.equal(foreign.model.status.peek(), "error");
    assert.deepEqual(foreign.model.attempts.peek(), []);
  } finally {
    foreign.model[Symbol.dispose]();
  }
});

test("a review that clears the active attempt keeps its receipt visible", async () => {
  const row = attempt();
  const reviewed = { ...message(), deliveryState: "idle" as const, activeSendAttemptId: null };
  const { model, server } = setup(async (_url, init) => {
    if (init?.method === "POST") {
      server.message = reviewed;
      return json({
        attempt: {
          ...row,
          state: "not_accepted",
          revision: 2,
          reviewOutcome: "not_accepted",
          canReviewAccepted: false,
          canReviewNotAccepted: false,
        },
        message: reviewed,
      });
    }
    return json({ attempts: [row], nextCursor: null });
  });
  try {
    await settled(model);
    assert.equal(model.requestReview(row, "not_accepted"), true);
    model.acknowledged.value = true;
    assert.equal(await model.confirm(), true);
    await settled(model);
    assert.match(model.notice.peek(), /Non-acceptance recorded/);
  } finally {
    model[Symbol.dispose]();
  }
});
