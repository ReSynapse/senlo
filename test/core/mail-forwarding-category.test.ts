import assert from "node:assert/strict";
import { test } from "node:test";
import { categoryForwardOutcome } from "../../src/core/mail-forwarding.ts";

test("category conditions match only a confident Clef answer for that category", () => {
  const clef = { categoryId: "invoices", confidence: 92, classificationModel: "clef-flash" };
  assert.deepEqual(categoryForwardOutcome(null, { ...clef, categoryId: null }), {
    outcome: "match",
  });
  assert.deepEqual(categoryForwardOutcome("invoices", clef), { outcome: "match" });
  assert.deepEqual(categoryForwardOutcome("invoices", { ...clef, confidence: 80 }), {
    outcome: "match",
  });
  assert.deepEqual(categoryForwardOutcome("invoices", { ...clef, categoryId: "work" }), {
    outcome: "no_match",
  });
  assert.deepEqual(categoryForwardOutcome("invoices", { ...clef, categoryId: null }), {
    outcome: "no_match",
  });
  assert.deepEqual(categoryForwardOutcome("invoices", { ...clef, confidence: 79 }), {
    outcome: "unknown",
    reason: "low_confidence",
  });
  assert.deepEqual(categoryForwardOutcome("invoices", { ...clef, confidence: null }), {
    outcome: "unknown",
    reason: "low_confidence",
  });
  // A hand-picked category is not Clef evidence and cannot release a copy.
  assert.deepEqual(
    categoryForwardOutcome("invoices", { ...clef, confidence: null, classificationModel: null }),
    { outcome: "unknown", reason: "classification_changed" },
  );
  assert.deepEqual(
    categoryForwardOutcome("invoices", {
      categoryId: null,
      confidence: null,
      classificationModel: null,
    }),
    { outcome: "unknown", reason: "classification_pending" },
  );
});
