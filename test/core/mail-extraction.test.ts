import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MAX_INVOICE_AMOUNT_MINOR,
  invoiceConditionSchema,
  invoiceEvidenceSchema,
  mailExtractionBindingSchema,
  type ExtractionLiteral,
  type InvoiceCondition,
  type InvoiceEvidence,
  type MailExtractionBinding,
} from "../../src/core/contracts/mail-extraction.ts";
import {
  invoiceConditionOutcome,
  invoiceEvidenceForReview,
  parseInvoiceAmountMinor,
  sameExtractionBinding,
  validExtractionLiteral,
  validInvoiceFacts,
} from "../../src/core/mail-extraction.ts";
import { isCurrentIsoCurrencyCode } from "../../src/core/iso-currency-codes.ts";

const binding: MailExtractionBinding = {
  mailId: "owned-mail",
  contentSha256: "a".repeat(64),
  sourceSha256: "b".repeat(64),
  schemaRevision: "invoice-total-v1",
  adapterRevision: "clairic-invoice-v1",
  model: "@cf/cloudflare/clairic",
  referenceDate: "2026-10-26",
};
const text = "Invoice total: EUR 1,234.56";
function literal(source: string, value: string): ExtractionLiteral {
  const start = source.indexOf(value);
  assert.ok(start >= 0);
  return { text: value, start, end: start + value.length };
}
function evidence(source = text): InvoiceEvidence {
  return {
    binding: { ...binding },
    facts: {
      amountMinor: 123456,
      currency: "EUR",
      amountLiteral: literal(source, "1,234.56"),
      currencyLiteral: literal(source, "EUR"),
      context: { text: source, start: 0, end: source.length },
      confidence: 0.95,
      pNull: 0.05,
    },
  };
}
function condition(overrides: Partial<InvoiceCondition> = {}): InvoiceCondition {
  return { comparison: "gt", amountMinor: 100000, currency: "EUR", mode: "review", ...overrides };
}
function outcome(
  value: unknown = evidence(),
  predicate: unknown = condition(),
  source = text,
  currentBinding: unknown = binding,
) {
  return invoiceConditionOutcome(predicate, value, {
    binding: currentBinding,
    text: source,
    complete: true,
    truncated: false,
  });
}

test("neutral invoice review accepts compatible literals at the exact provisional score thresholds without a rule", () => {
  const value = evidence();
  const reviewed = invoiceEvidenceForReview(value, {
    binding,
    text,
    complete: true,
    truncated: false,
  });
  assert.deepEqual(reviewed, { state: "ready", evidence: value });
  assert.equal(Object.hasOwn(reviewed, "outcome"), false);
  assert.equal(Object.hasOwn(reviewed, "automaticEligible"), false);
  const historical = evidence("📨 " + text);
  historical.binding.sourceSha256 = null;
  assert.deepEqual(
    invoiceEvidenceForReview(historical, {
      binding: historical.binding,
      text: "📨 " + text,
      complete: true,
      truncated: false,
    }),
    { state: "ready", evidence: historical },
  );
});

test("neutral review keeps incomplete source, missing evidence and invalid data distinct in the original order", () => {
  for (const flags of [
    { complete: false, truncated: false },
    { complete: true, truncated: true },
    { complete: false, truncated: true },
  ]) {
    for (const value of [undefined, null, {}, evidence()])
      assert.deepEqual(invoiceEvidenceForReview(value, { binding, text, ...flags }), {
        state: "unknown",
        reason: "incomplete_source",
      });
    assert.deepEqual(invoiceConditionOutcome({}, null, { binding, text, ...flags }), {
      outcome: "unknown",
      reason: "invalid_condition",
    });
  }
  for (const value of [undefined, null])
    assert.deepEqual(
      invoiceEvidenceForReview(value, { binding, text, complete: true, truncated: false }),
      {
        state: "unknown",
        reason: "missing_evidence",
      },
    );
  for (const value of [
    {},
    { binding, facts: null },
    { binding, facts: null, guess: evidence().facts },
  ])
    assert.deepEqual(
      invoiceEvidenceForReview(value, { binding, text, complete: true, truncated: false }),
      {
        state: "unknown",
        reason: "invalid_evidence",
      },
    );
});

test("neutral review rejects every changed binding component before using the evidence", () => {
  for (const change of [
    { mailId: "another-owned-mail" },
    { contentSha256: "c".repeat(64) },
    { sourceSha256: "c".repeat(64) },
    { sourceSha256: null },
    { schemaRevision: "invoice-total-v2" },
    { adapterRevision: "clairic-invoice-v2" },
    { model: "other-model" },
    { referenceDate: "2026-10-27" },
  ])
    assert.deepEqual(
      invoiceEvidenceForReview(evidence(), {
        binding: { ...binding, ...change },
        text,
        complete: true,
        truncated: false,
      }),
      { state: "unknown", reason: "stale_evidence" },
    );
});

test("neutral review rejects mismatched source spans, an unpaired currency and malformed scores", () => {
  const shifted = evidence();
  shifted.facts.amountLiteral.start++;
  shifted.facts.amountLiteral.end++;
  const unpaired = evidence();
  unpaired.facts.context = literal(text, "1,234.56");
  const wrongCurrency = evidence();
  wrongCurrency.facts.currency = "USD";
  for (const value of [shifted, unpaired, wrongCurrency])
    assert.deepEqual(
      invoiceEvidenceForReview(value, { binding, text, complete: true, truncated: false }),
      {
        state: "unknown",
        reason: "invalid_evidence",
      },
    );
  assert.deepEqual(
    invoiceEvidenceForReview(evidence(), {
      binding,
      text: text.replace("1,234.56", "1,234.57"),
      complete: true,
      truncated: false,
    }),
    { state: "unknown", reason: "invalid_evidence" },
  );
  for (const scores of [
    { confidence: NaN },
    { confidence: 1.01 },
    { pNull: -0.01 },
    { pNull: Infinity },
  ]) {
    const value = evidence();
    Object.assign(value.facts, scores);
    assert.deepEqual(
      invoiceEvidenceForReview(value, { binding, text, complete: true, truncated: false }),
      {
        state: "unknown",
        reason: "invalid_evidence",
      },
    );
  }
});

test("neutral review keeps low confidence unknown and condition neq retains that same unknown", () => {
  for (const scores of [{ confidence: 0.949999 }, { pNull: 0.050001 }]) {
    const value = evidence();
    Object.assign(value.facts, scores);
    assert.deepEqual(
      invoiceEvidenceForReview(value, { binding, text, complete: true, truncated: false }),
      {
        state: "unknown",
        reason: "low_confidence",
      },
    );
    assert.deepEqual(outcome(value, condition({ comparison: "neq", currency: "USD" })), {
      outcome: "unknown",
      reason: "low_confidence",
    });
  }
});

test("invoice amounts use exact bounded minor units with unambiguous decimal and grouping syntax", () => {
  const accepted = new Map([
    ["0", 0],
    ["0.00", 0],
    ["0,01", 1],
    ["12", 1200],
    ["1234.56", 123456],
    ["1234,56", 123456],
    ["1,234.56", 123456],
    ["1.234,56", 123456],
    ["1,234,567", 123456700],
    ["1.234.567", 123456700],
    ["1,234,567.89", 123456789],
    ["1.234.567,89", 123456789],
    ["1000000000.00", MAX_INVOICE_AMOUNT_MINOR],
  ]);
  for (const [value, expected] of accepted)
    assert.equal(parseInvoiceAmountMinor(value), expected, value);
  for (const value of [
    "",
    " 1.00",
    "1.00 ",
    "01.00",
    "+1.00",
    "-1.00",
    "−1.00",
    "(1.00)",
    "1,234",
    "1.234",
    "1.2",
    "1,2",
    "1.2345",
    "1e3",
    "NaN",
    "Infinity",
    "1,23.45",
    "1.23,45",
    "12,34,567.89",
    "1,234,56",
    "0,123.45",
    "1 234.56",
    "1'234.56",
    "€1.00",
    "1000000000.01",
    "999999999999999999999999",
  ])
    assert.equal(parseInvoiceAmountMinor(value), null, value);
});

test("review contracts allow only explicit supported currencies, safe bounds and valid binding dates", () => {
  for (const currency of ["EUR", "USD", "GBP", "CHF"] as const)
    assert.equal(invoiceConditionSchema.safeParse(condition({ currency })).success, true);
  for (const amountMinor of [-1, 0.1, MAX_INVOICE_AMOUNT_MINOR + 1, NaN, Infinity])
    assert.equal(invoiceConditionSchema.safeParse(condition({ amountMinor })).success, false);
  assert.equal(
    invoiceConditionSchema.safeParse(condition({ amountMinor: MAX_INVOICE_AMOUNT_MINOR })).success,
    true,
  );
  for (const override of [
    { currency: "JPY" },
    { currency: "eur" },
    { mode: "automatic" },
    { negated: true },
  ])
    assert.equal(invoiceConditionSchema.safeParse({ ...condition(), ...override }).success, false);
  for (const referenceDate of [
    "2026-02-29",
    "2026-04-31",
    "2026-00-01",
    "2026-01-00",
    "0000-01-01",
    "2026-1-01",
  ])
    assert.equal(
      mailExtractionBindingSchema.safeParse({ ...binding, referenceDate }).success,
      false,
    );
  assert.equal(
    mailExtractionBindingSchema.safeParse({ ...binding, referenceDate: "2028-02-29" }).success,
    true,
  );
  assert.equal(
    mailExtractionBindingSchema.safeParse({ ...binding, referenceDate: "2000-02-29" }).success,
    true,
  );
  assert.equal(
    mailExtractionBindingSchema.safeParse({ ...binding, referenceDate: "1900-02-29" }).success,
    false,
  );
  assert.equal(
    mailExtractionBindingSchema.safeParse({ ...binding, contentSha256: "A".repeat(64) }).success,
    false,
  );
  assert.equal(
    mailExtractionBindingSchema.safeParse({ ...binding, contentSha256: "a".repeat(63) }).success,
    false,
  );
  assert.equal(
    invoiceEvidenceSchema.safeParse({ ...evidence(), raw: { guess: "private" } }).success,
    false,
  );
});

test("literal offsets address exact UTF-16 text without splitting surrogate pairs or normalizing Unicode", () => {
  const source = "📨 Café EUR 1,234.56";
  assert.equal(validExtractionLiteral(literal(source, "EUR"), source), true);
  assert.equal(validExtractionLiteral(literal(source, "📨"), source), true);
  assert.equal(validExtractionLiteral({ text: "\udce8", start: 1, end: 2 }, source), false);
  assert.equal(validExtractionLiteral({ text: "\ud83d", start: 0, end: 1 }, source), false);
  assert.equal(validExtractionLiteral({ text: "EUR", start: 7, end: 10 }, source), false);
  assert.equal(validExtractionLiteral({ text: "EUR", start: -1, end: 2 }, source), false);
  assert.equal(validExtractionLiteral({ text: "EUR", start: 50, end: 53 }, source), false);
  assert.equal(validExtractionLiteral({ text: "EUR", start: 8, end: 12 }, source), false);
  assert.equal(validExtractionLiteral({ text: "Café", start: 3, end: 8 }, source), false);
  assert.deepEqual(outcome(evidence(source), condition(), source), { outcome: "match" });
});

test("a review hint requires exact validated amount and explicit currency inside the same source context", () => {
  assert.equal(validInvoiceFacts(evidence().facts, text), true);
  const missingCurrency = evidence();
  missingCurrency.facts.context = literal(text, "1,234.56");
  assert.deepEqual(outcome(missingCurrency), { outcome: "unknown", reason: "invalid_evidence" });
  const missingAmount = evidence();
  missingAmount.facts.context = literal(text, "EUR");
  assert.deepEqual(outcome(missingAmount), { outcome: "unknown", reason: "invalid_evidence" });
  const wrongAmount = evidence();
  wrongAmount.facts.amountMinor += 1;
  assert.deepEqual(outcome(wrongAmount), { outcome: "unknown", reason: "invalid_evidence" });
  const wrongCurrency = evidence();
  wrongCurrency.facts.currency = "USD";
  assert.deepEqual(outcome(wrongCurrency), { outcome: "unknown", reason: "invalid_evidence" });
  for (const source of [
    "NEURON 1,234.56",
    "𐐀EUR 1,234.56",
    "EUR -1,234.56",
    "EUR - 1,234.56",
    "EUR 11,234.56",
    "EUR 1,234.567",
    "EUR (1,234.56)",
    "EUR ( 1,234.56 )",
    "EUR 1,234.56 / USD 999.00",
  ])
    assert.deepEqual(outcome(evidence(source), condition(), source), {
      outcome: "unknown",
      reason: "invalid_evidence",
    });
  const changedSource = text.replace("EUR", "USD");
  assert.deepEqual(outcome(evidence(), condition(), changedSource), {
    outcome: "unknown",
    reason: "invalid_evidence",
  });
});

test("a monetary literal cannot be a prefix or suffix of an exponent, percentage or extended token", () => {
  for (const source of [
    "USD 19.99e3",
    "USD 19.99E+3",
    "USD 19.99%",
    "USD 19.99٪",
    "USD 19.99％",
    "USD 19.99‰",
    "USD 19.99-",
    "USD 19.99+",
    "USD 19.99−",
    "USD 19.99－",
    "USD 19.99＋",
    "USD 19.99_total",
    "USD 19.99²",
    "USD 19.99𐐀",
    "USD total_19.99",
    "USD x19.99",
    "USD 𐐀19.99",
    "USD ²19.99",
  ]) {
    const value = evidence();
    value.facts = {
      ...value.facts,
      amountMinor: 1999,
      currency: "USD",
      amountLiteral: literal(source, "19.99"),
      currencyLiteral: literal(source, "USD"),
      context: literal(source, source),
    };
    assert.equal(validInvoiceFacts(value.facts, source), false, source);
    assert.deepEqual(
      outcome(value, condition({ comparison: "neq", currency: "USD" }), source),
      { outcome: "unknown", reason: "invalid_evidence" },
      source,
    );
  }
});

test("unsupported ISO currency conflicts stay unknown without expanding supported monetary units", () => {
  for (const currency of ["JPY", "CAD", "XAU", "XCG"]) {
    assert.equal(isCurrentIsoCurrencyCode(currency), true, currency);
    assert.equal(invoiceConditionSchema.safeParse({ ...condition(), currency }).success, false);
    for (const source of [
      `Invoice total: EUR 1,234.56 vs ${currency} 200000`,
      `${currency}/EUR 1,234.56`,
      `EUR 1,234.56 (${currency})`,
    ]) {
      assert.equal(validInvoiceFacts(evidence(source).facts, source), false, source);
      for (const comparison of ["gt", "neq"] as const)
        assert.deepEqual(outcome(evidence(source), condition({ comparison }), source), {
          outcome: "unknown",
          reason: "invalid_evidence",
        });
    }
  }
});

test("ordinary uppercase words and currency-code substrings are not conflicting currency tokens", () => {
  for (const word of ["VAT", "DUE", "FOO", "cad", "jpy"])
    assert.equal(isCurrentIsoCurrencyCode(word), false, word);
  for (const word of [
    "VAT DUE",
    "CADENCE",
    "JPYCAD",
    "CAD_ledger",
    "_CAD",
    "2JPY",
    "JPY2",
    "éJPY",
    "JPYé",
    "𐐀JPY",
    "JPY𐐀",
    "²CAD",
    "CAD²",
  ]) {
    const source = `${word}: EUR 1,234.56`;
    assert.equal(validInvoiceFacts(evidence(source).facts, source), true, source);
    assert.deepEqual(outcome(evidence(source), condition(), source), { outcome: "match" }, source);
  }
});

test("every binding field fences reused evidence, including null original identity and extraction date", () => {
  assert.equal(sameExtractionBinding(binding, { ...binding }), true);
  for (const changed of [
    { mailId: "other-mail" },
    { contentSha256: "c".repeat(64) },
    { sourceSha256: "c".repeat(64) },
    { sourceSha256: null },
    { schemaRevision: "invoice-total-v2" },
    { adapterRevision: "clairic-invoice-v2" },
    { model: "other-model" },
    { referenceDate: "2026-10-27" },
  ]) {
    const current = { ...binding, ...changed };
    assert.equal(sameExtractionBinding(binding, current), false);
    assert.deepEqual(outcome(evidence(), condition(), text, current), {
      outcome: "unknown",
      reason: "stale_evidence",
    });
  }
  const historical = evidence();
  historical.binding.sourceSha256 = null;
  assert.deepEqual(outcome(historical, condition(), text, historical.binding), {
    outcome: "match",
  });
});

test("provisional score thresholds are inclusive and malformed, missing or uncertain scores remain unknown", () => {
  assert.deepEqual(outcome(), { outcome: "match" });
  for (const scores of [{ confidence: 0.949999 }, { pNull: 0.050001 }]) {
    const value = evidence();
    Object.assign(value.facts, scores);
    assert.deepEqual(outcome(value), { outcome: "unknown", reason: "low_confidence" });
  }
  for (const scores of [
    { confidence: -0.1 },
    { confidence: 1.1 },
    { confidence: NaN },
    { confidence: null },
    { pNull: -0.1 },
    { pNull: Infinity },
    { pNull: undefined },
  ]) {
    const value = evidence();
    Object.assign(value.facts, scores);
    assert.deepEqual(outcome(value), { outcome: "unknown", reason: "invalid_evidence" });
  }
  for (const missing of [null, undefined])
    assert.deepEqual(
      invoiceConditionOutcome(condition(), missing, {
        binding,
        text,
        complete: true,
        truncated: false,
      }),
      { outcome: "unknown", reason: "missing_evidence" },
    );
  assert.deepEqual(outcome({ binding, facts: null, guess: evidence().facts }), {
    outcome: "unknown",
    reason: "invalid_evidence",
  });
});

test("all six comparisons use exact integers and a different supported currency never undergoes conversion", () => {
  for (const [comparison, expected] of [
    ["gt", "no_match"],
    ["gte", "match"],
    ["lt", "no_match"],
    ["lte", "match"],
    ["eq", "match"],
    ["neq", "no_match"],
  ] as const)
    assert.deepEqual(outcome(evidence(), condition({ comparison, amountMinor: 123456 })), {
      outcome: expected,
    });
  assert.deepEqual(outcome(evidence(), condition({ comparison: "neq", amountMinor: 123455 })), {
    outcome: "match",
  });
  assert.deepEqual(outcome(evidence(), condition({ comparison: "lt", amountMinor: 123457 })), {
    outcome: "match",
  });
  for (const comparison of ["gt", "gte", "lt", "lte", "eq", "neq"] as const)
    assert.deepEqual(outcome(evidence(), condition({ comparison, currency: "USD" })), {
      outcome: "no_match",
    });
  for (const [amountText, amountMinor] of [
    ["0.00", 0],
    ["1000000000.00", MAX_INVOICE_AMOUNT_MINOR],
  ] as const) {
    const source = `Invoice total: CHF ${amountText}`;
    const value = evidence();
    value.facts = {
      amountMinor,
      currency: "CHF",
      amountLiteral: literal(source, amountText),
      currencyLiteral: literal(source, "CHF"),
      context: literal(source, source),
      confidence: 1,
      pNull: 0,
    };
    assert.deepEqual(
      outcome(value, condition({ comparison: "eq", amountMinor, currency: "CHF" }), source),
      { outcome: "match" },
    );
  }
});

test("unknown survives neq, invalid negation, incomplete input and otherwise valid currency mismatches", () => {
  const uncertain = evidence();
  uncertain.facts.confidence = 0.94;
  assert.deepEqual(outcome(uncertain, condition({ comparison: "neq", currency: "USD" })), {
    outcome: "unknown",
    reason: "low_confidence",
  });
  assert.deepEqual(outcome(null, condition({ comparison: "neq" })), {
    outcome: "unknown",
    reason: "missing_evidence",
  });
  assert.deepEqual(outcome(evidence(), { ...condition(), negated: true }), {
    outcome: "unknown",
    reason: "invalid_condition",
  });
  for (const completeness of [
    { complete: false, truncated: false },
    { complete: true, truncated: true },
    { complete: false, truncated: true },
  ])
    assert.deepEqual(
      invoiceConditionOutcome(condition({ comparison: "neq" }), evidence(), {
        binding,
        text,
        ...completeness,
      }),
      { outcome: "unknown", reason: "incomplete_source" },
    );
  const ambiguous = evidence();
  const source = "Invoice total: EUR 1,234";
  ambiguous.facts.amountLiteral = literal(source, "1,234");
  ambiguous.facts.currencyLiteral = literal(source, "EUR");
  ambiguous.facts.context = literal(source, source);
  assert.deepEqual(outcome(ambiguous, condition({ comparison: "neq" }), source), {
    outcome: "unknown",
    reason: "invalid_evidence",
  });
});
