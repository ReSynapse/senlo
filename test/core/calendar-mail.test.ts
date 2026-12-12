import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError, type ApiClient } from "../../src/core/api/client.ts";
import { uploadAttachment } from "../../src/core/contracts/attachments.ts";
import { createDraft, getMail, sendDraft } from "../../src/core/contracts/mail.ts";
import { base64Text, sendCalendarMessage } from "../../src/core/calendar-mail.ts";

const message = {
  mailboxId: "box-1",
  to: "ada@remote.example.test",
  subject: "Accepted: Roadmap review",
  text: "Accepted.",
  ics: "BEGIN:VCALENDAR\r\nMETHOD:REPLY\r\nEND:VCALENDAR\r\n",
  replyToId: "mail-1",
  ids: {
    requestId: "11111111-1111-4111-8111-111111111111",
    uploadId: "22222222-2222-4222-8222-222222222222",
    intentId: "33333333-3333-4333-8333-333333333333",
  },
};

function fixture(
  options: {
    failAt?: unknown;
    error?: Error;
    attempt?: string;
    existing?: { folder: string; deliveryState: string };
  } = {},
) {
  const calls: { endpoint: unknown; input: Record<string, unknown> }[] = [];
  const api = {
    call: async (endpoint: unknown, input: Record<string, unknown>) => {
      calls.push({ endpoint, input });
      if (endpoint === options.failAt) throw options.error ?? new ApiError(0, "network_error", "x");
      if (endpoint === createDraft)
        return {
          message: {
            id: "draft-1",
            sendRevision: 0,
            ...(options.existing ?? { folder: "drafts", deliveryState: "idle" }),
          },
        };
      if (endpoint === getMail) return { message: { id: "draft-1", sendRevision: 1 } };
      if (endpoint === sendDraft) return { attempt: { state: options.attempt ?? "accepted" } };
      return {};
    },
  } as unknown as ApiClient;
  return { api, calls };
}

test("base64 of text matches the platform encoder for every padding length", () => {
  for (const text of ["", "a", "ab", "abc", "abcd", "Réunion — 10h", message.ics])
    assert.equal(base64Text(text), Buffer.from(text, "utf8").toString("base64"));
});

test("a calendar message is a draft with invite.ics, sent at the revision the file produced", async () => {
  const f = fixture();
  assert.deepEqual(await sendCalendarMessage(f.api, message), {
    mailId: "draft-1",
    state: "accepted",
  });
  assert.deepEqual(
    f.calls.map((call) => call.endpoint),
    [createDraft, uploadAttachment, getMail, sendDraft],
  );
  // Every step carries the identity the server gave this message.
  assert.deepEqual(f.calls[0]!.input.body, {
    requestId: message.ids.requestId,
    mailboxId: "box-1",
    to: "ada@remote.example.test",
    cc: "",
    bcc: "",
    subject: "Accepted: Roadmap review",
    text: "Accepted.",
    replyToId: "mail-1",
  });
  assert.deepEqual(f.calls[1]!.input.body, {
    filename: "invite.ics",
    type: "text/calendar",
    content: Buffer.from(message.ics).toString("base64"),
    uploadId: message.ids.uploadId,
  });
  assert.deepEqual(f.calls[3]!.input.body, { intentId: message.ids.intentId, revision: 1 });
});

test("only an accepted attempt reads as sent; an unknown one is never reported as sent or failed", async () => {
  for (const [attempt, state] of [
    ["accepted", "accepted"],
    ["unknown", "unknown"],
    ["sending", "unknown"],
    ["conflict", "unknown"],
    ["not_accepted", "failed"],
  ] as const) {
    const f = fixture({ attempt });
    assert.equal((await sendCalendarMessage(f.api, message)).state, state, attempt);
  }
  // A lost answer to the send itself is unknown; a refusal from the server is not sent.
  const lost = fixture({ failAt: sendDraft });
  assert.deepEqual(await sendCalendarMessage(lost.api, message), {
    mailId: "draft-1",
    state: "unknown",
  });
  const refused = fixture({
    failAt: sendDraft,
    error: new ApiError(422, "unprocessable", "at most 10 recipients"),
  });
  assert.deepEqual(await sendCalendarMessage(refused.api, message), {
    mailId: "draft-1",
    state: "failed",
  });
});

test("doing it again reuses the draft: one already sent or sending is not sent twice", async () => {
  const sent = fixture({ existing: { folder: "sent", deliveryState: "idle" } });
  assert.deepEqual(await sendCalendarMessage(sent.api, message), {
    mailId: "draft-1",
    state: "accepted",
  });
  assert.deepEqual(
    sent.calls.map((call) => call.endpoint),
    [createDraft],
  );
  const sending = fixture({ existing: { folder: "drafts", deliveryState: "sending" } });
  assert.equal((await sendCalendarMessage(sending.api, message)).state, "unknown");
  assert.equal(sending.calls.length, 1);
});

test("a step that fails before the send leaves a draft and reports that nothing left", async () => {
  const none = fixture({ failAt: createDraft });
  assert.deepEqual(await sendCalendarMessage(none.api, message), { mailId: null, state: "failed" });
  for (const step of [uploadAttachment, getMail]) {
    const f = fixture({ failAt: step });
    assert.deepEqual(await sendCalendarMessage(f.api, message), {
      mailId: "draft-1",
      state: "failed",
    });
    assert.equal(
      f.calls.some((call) => call.endpoint === sendDraft),
      false,
    );
  }
});
