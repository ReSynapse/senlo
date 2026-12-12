import assert from "node:assert/strict";
import { test } from "node:test";
import { classificationEmail } from "../../src/worker/mail-classification-input.ts";

test("classification excludes explicit reply history and signatures from its excerpt", () => {
  assert.equal(
    classificationEmail(
      "Re: Invoice",
      "Please pay invoice 42.\r\n\r\nOn Monday, Pat wrote:\r\n> Old newsletter\r\n> Old body",
    ).text,
    "Please pay invoice 42.",
  );
  assert.equal(
    classificationEmail("Invoice", "Please pay invoice 42.\n-- \nA long signature").text,
    "Please pay invoice 42.",
  );
  assert.equal(
    classificationEmail("Reply", "Current work.\n-----Original Message-----\nOld invoice").text,
    "Current work.",
  );
});

test("classification keeps forwarded evidence, quote-only mail and unmarked closing text", () => {
  const forwarded = "Please review.\n---------- Forwarded message ---------\nInvoice 42 is due.";
  assert.equal(classificationEmail("Fwd: Invoice", forwarded).text, forwarded);
  assert.equal(
    classificationEmail("Quote", "> Please pay invoice 42.").text,
    "> Please pay invoice 42.",
  );
  const quotedReply = "On Monday, Pat wrote:\n> Please pay invoice 42.";
  assert.equal(classificationEmail("Quote", quotedReply).text, quotedReply);
  assert.equal(
    classificationEmail("Reply", `${quotedReply}\n\nAlready paid.`).text,
    "Already paid.",
  );
  assert.equal(
    classificationEmail("Work", "Regards,\nPlease send the proposal.").text,
    "Regards,\nPlease send the proposal.",
  );
});

test("classification bounds UTF-8 bytes without splitting multilingual characters", () => {
  const result = classificationEmail("💾".repeat(500), "é💾".repeat(10000));
  assert.equal(new TextEncoder().encode(result.subject).byteLength, 512);
  assert.ok(new TextEncoder().encode(result.text).byteLength <= 4096);
  assert.ok(result.subject.isWellFormed());
  assert.ok(result.text.isWellFormed());
  assert.ok(!result.text.includes("�"));
});
