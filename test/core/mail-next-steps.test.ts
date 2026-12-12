import assert from "node:assert/strict";
import { test } from "node:test";
import { mailSchema, type Mail } from "../../src/core/contracts/mail.ts";
import { archiveSha256 } from "../../src/core/archive-hash.ts";
import { mailSuggestions, suggestionSourceText } from "../../src/core/mail-suggestions.ts";
import { primaryNextStep, validMailNextSteps } from "../../src/core/mail-next-steps.ts";
import {
  createNextStepsRequest,
  decodeNextStepsResponse,
  extractMailNextSteps,
} from "../../src/worker/mail-next-steps-provider.ts";
import { nextStepCases, capturedNextSteps } from "../support/mail-next-steps.ts";
import { mailNextStepsReceiptSchema } from "../../src/core/contracts/mail-next-steps.ts";

const policy = { task: true, taskDueDate: true, calendar: true };
function source(text: string): Mail {
  return mailSchema.parse({
    id: "source",
    mailboxId: "box",
    from: "sender@example.test",
    to: "owner@example.test",
    senderName: "Sender",
    subject: "Review",
    text,
    folder: "inbox",
    originFolder: "inbox",
    unread: false,
    starred: false,
    categoryId: null,
    confidence: null,
    classificationModel: null,
    receivedAt: "2026-10-29T10:00:00.000Z",
    replyToId: null,
    isDemo: false,
    deliveryState: "idle",
  });
}
const binding = (mail: Mail) => ({
  mailId: mail.id,
  contentSha256: archiveSha256(new TextEncoder().encode(suggestionSourceText(mail))),
  sourceSha256: null,
  schemaRevision: "mail-next-steps-v1",
  adapterRevision: "clairic-next-steps-v1",
  model: "@cf/cloudflare/clairic",
  referenceDate: "2026-10-29",
});
function fixture(index = 6) {
  const item = nextStepCases[index]!,
    mail = source(item.text),
    text = suggestionSourceText(mail);
  const raw = capturedNextSteps(text, {
    task: item.task,
    event: item.event,
    primary: item.expected[0] === "task" ? item.task : item.event,
  });
  const decode = (value: unknown = raw) =>
    decodeNextStepsResponse(binding(mail), { text, complete: true }, value);
  const result = decode();
  assert.equal(result.state, "ready");
  if (result.state !== "ready") throw Error("fixture");
  const receipt = mailNextStepsReceiptSchema.parse({
    mailId: mail.id,
    extractionId: "capture",
    revision: 1,
    state: "ready",
    reason: null,
    evidence: result.evidence,
    nextAttemptAt: null,
    reviewRequired: true,
  });
  return { item, mail, text, raw, decode, receipt };
}
test("captured contract corpus selects outstanding work and preserves explicit priority", () => {
  for (let index = 0; index < nextStepCases.length; index++) {
    const f = fixture(index);
    assert.deepEqual(
      mailSuggestions(f.mail, f.receipt, policy).map((row) => row.id),
      f.item.expected,
      f.item.id,
    );
    assert.equal(validMailNextSteps(f.receipt.evidence, f.text), true);
  }
});
test("a task and a meeting keep their distinct source titles", () => {
  const task = "Please Send report for RES-42 by 2026-11-02.",
    event =
      "Confirmed Coffee with Nina in Brussels from 2026-11-03T10:00:00+01:00 to 2026-11-03T11:00:00+01:00, Europe/Brussels.",
    mail = source(`${task}\n${event}`),
    text = suggestionSourceText(mail);
  const result = decodeNextStepsResponse(
    binding(mail),
    { text, complete: true },
    capturedNextSteps(text, {
      task,
      event,
      primary: task,
      taskTitle: "Send report",
      eventTitle: "Coffee with Nina",
    }),
  );
  assert.equal(result.state, "ready");
  if (result.state !== "ready") throw Error("fixture");
  const receipt = mailNextStepsReceiptSchema.parse({
    mailId: mail.id,
    extractionId: "capture",
    revision: 1,
    state: "ready",
    reason: null,
    evidence: result.evidence,
    nextAttemptAt: null,
    reviewRequired: true,
  });
  assert.deepEqual(
    mailSuggestions(mail, receipt, policy).map((row) => row.values.title),
    ["Send report", "Coffee with Nina"],
  );
});
test("explicit undated tasks keep missing dates, projects and notes empty", () => {
  const task = "Please Call supplier.",
    mail = source(`Task: Call supplier\n${task}`),
    text = suggestionSourceText(mail);
  const result = decodeNextStepsResponse(
    binding(mail),
    { text, complete: true },
    capturedNextSteps(text, { task, event: null, primary: task, taskTitle: "Call supplier" }),
  );
  assert.equal(result.state, "ready");
  if (result.state !== "ready") throw Error("fixture");
  const receipt = mailNextStepsReceiptSchema.parse({
    mailId: mail.id,
    extractionId: "capture",
    revision: 1,
    state: "ready",
    reason: null,
    evidence: result.evidence,
    nextAttemptAt: null,
    reviewRequired: true,
  });
  const rows = mailSuggestions(mail, receipt, policy);
  assert.deepEqual(
    rows.map((row) => row.id),
    ["task"],
  );
  assert.deepEqual(rows[0]!.values, { title: "Call supplier", notes: "", dueDate: null });
  assert.match(rows[0]!.reason, /outstanding task request/);
  assert.deepEqual(mailSuggestions(mail, receipt, { ...policy, task: false }), []);
});
test("action intent gates relevance; uncertain priority preserves independently supported proposals", () => {
  const f = fixture();
  for (const key of ["taskIntent", "eventIntent"] as const) {
    const receipt = structuredClone(f.receipt);
    receipt.evidence!.intents[key] = null;
    assert.equal(
      mailSuggestions(f.mail, receipt, policy).some(
        (row) => row.id === (key === "taskIntent" ? "task" : "event"),
      ),
      false,
    );
  }
  for (const change of ["missing", "weak", "outside", "ambiguous"]) {
    const receipt = structuredClone(f.receipt),
      intents = receipt.evidence!.intents;
    if (change === "missing") intents.primaryIntent = null;
    if (change === "weak") intents.primaryIntent!.confidence = 0.5;
    if (change === "outside") intents.primaryIntent = { ...receipt.evidence!.facts.title! };
    if (change === "ambiguous") intents.eventIntent = intents.taskIntent;
    // The title occurs inside the task phrase, so use the subject for an outside phrase.
    if (change === "outside")
      intents.primaryIntent = {
        value: "Subject",
        literal: { text: "Subject", start: 0, end: 7 },
        confidence: 0.99,
        pNull: 0.001,
      };
    assert.equal(primaryNextStep(receipt.evidence!), null, change);
    assert.deepEqual(
      mailSuggestions(f.mail, receipt, policy).map((row) => row.id),
      ["event", "task"],
      change,
    );
  }
  const proposals = mailSuggestions(f.mail, f.receipt, { ...policy, task: false });
  assert.deepEqual(
    proposals.map((row) => row.id),
    ["event"],
    "opt-outs filter model priority without adding a new action",
  );
  assert.ok(mailSuggestions(f.mail, f.receipt, policy)[0]!.quotes.includes(f.item.task!));
});
test("intent response decoding rejects bad source, scores, spans, types and unbounded payloads", () => {
  const f = fixture();
  const mutate = (change: (raw: ReturnType<typeof capturedNextSteps>) => void) => {
    const raw = structuredClone(f.raw);
    change(raw);
    return f.decode(raw);
  };
  for (const result of [
    mutate((raw) => {
      raw.answers.taskIntent!.confidence = NaN;
    }),
    mutate((raw) => {
      raw.answers.taskIntent!.p_null = -1;
    }),
    mutate((raw) => {
      raw.answers.taskIntent!.span = [0, 3];
    }),
    mutate((raw) => {
      raw.answers.taskIntent!.value = "invented action";
    }),
    mutate((raw) => {
      raw.answers.taskIntent!.type = "date";
    }),
    mutate((raw) => {
      delete raw.answers.primaryIntent;
    }),
    mutate((raw) => {
      raw.state_text += "changed";
    }),
    mutate((raw) => {
      raw.truncated = true;
    }),
    f.decode({ ...f.raw, padding: "x".repeat(65537) }),
  ])
    assert.equal(result.state, "unknown");
  assert.equal(
    createNextStepsRequest(
      { ...binding(f.mail), schemaRevision: "mail-details-v1" },
      { text: f.text, complete: true },
    ).state,
    "unknown",
  );
  assert.deepEqual(
    mailSuggestions({ ...f.mail, text: f.mail.text + "changed" }, f.receipt, policy),
    [],
  );
});
test("one admitted next-step request uses one bounded extraction call and returns no executable control", async () => {
  const f = fixture();
  let calls = 0;
  const result = await extractMailNextSteps(
    {
      run: async (model, request) => {
        calls++;
        assert.equal(model, "@cf/cloudflare/clairic");
        assert.equal(request.state, f.text);
        assert.ok(
          "taskIntent" in request.fields &&
            "eventIntent" in request.fields &&
            "primaryIntent" in request.fields,
        );
        assert.match(request.fields.taskIntent.instructions, /completed, withdrawn, cancelled/);
        return { ...f.raw, executable: { url: "https://untrusted.example.test", code: "send()" } };
      },
    },
    binding(f.mail),
    { text: f.text, complete: true },
  );
  assert.equal(calls, 1);
  assert.equal(result.state, "ready");
  assert.ok(!JSON.stringify(result).includes("untrusted.example.test"));
  await extractMailNextSteps(
    {
      run: async () => {
        calls++;
        return f.raw;
      },
    },
    binding(f.mail),
    { text: f.text, complete: false },
  );
  assert.equal(calls, 1);
});
