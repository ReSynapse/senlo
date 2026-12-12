import assert from "node:assert/strict";
import { test } from "node:test";
import { signal } from "@preact/signals-core";
import { archiveSha256 } from "../../src/core/archive-hash.ts";
import { detailsConditionOutcome, validDetailValue } from "../../src/core/mail-details.ts";
import { decodeDetailsResponse } from "../../src/worker/mail-details-provider.ts";
import { capturedDetails, detailsBody } from "../support/mail-details.ts";
import { createApiClient } from "../../src/core/api/client.ts";
import { MailDetailsModel } from "../../src/core/models/mail-details.ts";
import type { MailDetailsReceipt } from "../../src/core/contracts/mail-details.ts";
import { InvoiceAssistanceModel } from "../../src/core/models/invoice-assistance.ts";
import type { MailInvoiceFacts } from "../../src/core/contracts/mail-invoice-facts.ts";
const binding = {
  mailId: "m",
  contentSha256: archiveSha256(new TextEncoder().encode(detailsBody)),
  sourceSha256: null,
  schemaRevision: "mail-details-v1",
  adapterRevision: "clairic-details-v1",
  model: "@cf/cloudflare/clairic",
  referenceDate: "2026-10-28",
} as const;
function ready() {
  const result = decodeDetailsResponse(
    binding,
    { text: detailsBody, complete: true },
    capturedDetails(detailsBody),
  );
  assert.equal(result.state, "ready");
  if (result.state !== "ready") throw new Error("fixture");
  return result.evidence;
}
test("typed detail evidence validates literal source and combined comparisons, including unknown negation", () => {
  const evidence = ready(),
    current = { binding, text: detailsBody };
  assert.equal(
    detailsConditionOutcome(
      {
        project: { comparison: "contains", value: "RES" },
        dueDate: { comparison: "before", value: "2026-11-03" },
      },
      evidence,
      current,
    ).outcome,
    "match",
  );
  assert.equal(
    detailsConditionOutcome(
      { project: { comparison: "eq", value: "OTHER" }, dueDate: null },
      evidence,
      current,
    ).outcome,
    "no_match",
  );
  for (const field of [null, { ...evidence.facts.projectReference!, confidence: 0.1 }])
    assert.equal(
      detailsConditionOutcome(
        { project: { comparison: "neq", value: "OTHER" }, dueDate: null },
        { ...evidence, facts: { ...evidence.facts, projectReference: field } },
        current,
      ).outcome,
      "unknown",
    );
  assert.equal(
    detailsConditionOutcome(
      { project: { comparison: "eq", value: "RES-42" }, dueDate: null },
      evidence,
      { binding: { ...binding, mailId: "other" }, text: detailsBody },
    ).outcome,
    "unknown",
  );
});
test("details decoder rejects incomplete, corrupt, guessed, impossible, ambiguous and stale evidence", () => {
  for (const mutate of [
    (value: ReturnType<typeof capturedDetails>) => {
      value.truncated = true;
    },
    (value: ReturnType<typeof capturedDetails>) => {
      value.state_text = "changed";
    },
    (value: ReturnType<typeof capturedDetails>) => {
      value.answers.title!.span = [0, 5];
    },
    (value: ReturnType<typeof capturedDetails>) => {
      value.answers.dueDate!.value = "2026-02-30";
    },
    (value: ReturnType<typeof capturedDetails>) => {
      value.answers.startsAt!.value = "2026-11-03T10:00:00";
    },
    (value: ReturnType<typeof capturedDetails>) => {
      value.answers.projectReference!.confidence = Number.NaN;
    },
  ]) {
    const response = capturedDetails(detailsBody);
    mutate(response);
    assert.equal(
      decodeDetailsResponse(binding, { text: detailsBody, complete: true }, response).state,
      "unknown",
    );
  }
  assert.equal(
    decodeDetailsResponse(
      binding,
      { text: detailsBody, complete: false },
      capturedDetails(detailsBody),
    ).state,
    "unknown",
  );
  const response = capturedDetails(detailsBody, "missing");
  Object.assign(response.answers.title!, { guess: "Review contract" });
  assert.equal(
    decodeDetailsResponse(binding, { text: detailsBody, complete: true }, response).state,
    "unknown",
  );
  assert.equal(validDetailValue("timezone", "CET"), false);
});
test("review loads change no fields; apply revalidates and fences editor edits, authority changes and changed evidence", async () => {
  const receipt: MailDetailsReceipt = {
    mailId: "m",
    extractionId: "e",
    revision: 2,
    state: "ready",
    reason: null,
    evidence: ready(),
    nextAttemptAt: null,
    reviewRequired: true,
  };
  let during = () => {},
    reads = 0;
  const api = createApiClient({
    baseUrl: "https://example.test",
    fetch: async () => {
      reads++;
      during();
      return Response.json({ facts: receipt });
    },
  });
  const context = signal<{ key: string; mailId: string } | null>({
    key: "owner:org:m",
    mailId: "m",
  });
  const model = new MailDetailsModel(api, context);
  let applied = "";
  try {
    assert.equal(await model.load(), true);
    assert.equal(reads, 1);
    assert.equal(applied, "");
    assert.equal(
      await model.apply("title", (value) => {
        applied = value;
      }),
      true,
    );
    assert.equal(applied, "Review contract");
    let edit = 0;
    const version = edit;
    during = () => {
      edit++;
    };
    assert.equal(
      await model.apply(
        "dueDate",
        (value) => {
          applied = value;
        },
        () => edit === version,
      ),
      false,
    );
    assert.equal(applied, "Review contract");
    during = () => {
      context.value = null;
    };
    assert.equal(
      await model.apply("title", (value) => {
        applied = value;
      }),
      false,
    );
    assert.equal(model.receipt.peek(), null);
  } finally {
    model[Symbol.dispose]();
  }
});

test("lost details POST requires read-only recovery before resuming and never applies guessed or changed evidence", async () => {
  let stored = false,
    posts = 0,
    reads = 0;
  const readyReceipt: MailDetailsReceipt = {
    mailId: "m",
    extractionId: "e",
    revision: 2,
    state: "ready",
    reason: null,
    evidence: ready(),
    nextAttemptAt: null,
    reviewRequired: true,
  };
  const api = createApiClient({
    baseUrl: "https://example.test",
    fetch: async (_url, init) => {
      if (init?.method === "POST") {
        posts++;
        stored = true;
        throw new Error("lost synthetic reply");
      }
      reads++;
      return Response.json({
        facts: stored
          ? readyReceipt
          : {
              ...readyReceipt,
              extractionId: null,
              revision: null,
              state: "unknown",
              reason: "missing_evidence",
              evidence: null,
            },
      });
    },
  });
  const model = new MailDetailsModel(api, signal({ key: "owner:m", mailId: "m" }));
  try {
    assert.equal(await model.load(), false);
    assert.equal(posts, 1);
    assert.equal(model.unconfirmed.peek(), true);
    assert.equal(await model.load(), false);
    assert.equal(posts, 1);
    assert.equal(await model.check(), true);
    assert.equal(posts, 1);
    assert.equal(reads, 2);
    assert.equal(await model.apply("title", () => false), false);
    assert.equal(model.notice.peek(), "");
    readyReceipt.revision = (readyReceipt.revision ?? 0) + 1;
    assert.equal(
      await model.apply("title", () => {
        throw new Error("stale apply");
      }),
      false,
    );
  } finally {
    model[Symbol.dispose]();
  }
});

test("calendar invoice assistance reuses the canonical facts and revalidates explicit title/notes applications", async () => {
  const text = "Total due: EUR 1250.00";
  const literal = (value: string) => ({
    text: value,
    start: text.indexOf(value),
    end: text.indexOf(value) + value.length,
  });
  const receipt: MailInvoiceFacts = {
    mailId: "m",
    extractionId: "invoice-e",
    revision: 2,
    state: "ready",
    reason: null,
    nextAttemptAt: null,
    reviewRequired: true,
    evidence: {
      binding: {
        ...binding,
        schemaRevision: "invoice-total-v1",
        adapterRevision: "clairic-invoice-v1",
      },
      facts: {
        amountMinor: 125000,
        currency: "EUR",
        amountLiteral: literal("1250.00"),
        currencyLiteral: literal("EUR"),
        context: literal(text),
        confidence: 0.99,
        pNull: 0.001,
      },
    },
  };
  let writes = 0,
    edit = 0,
    during = () => {};
  const api = createApiClient({
    baseUrl: "https://example.test",
    fetch: async (_url, init) => {
      if (init?.method === "POST") writes++;
      during();
      return Response.json({ facts: structuredClone(receipt) });
    },
  });
  const model = new InvoiceAssistanceModel(api, signal({ key: "owner:m", mailId: "m" }));
  try {
    let field = "My unsaved field";
    assert.equal(await model.load(), true);
    assert.equal(String(field), "My unsaved field");
    assert.equal(writes, 0);
    assert.equal(
      await model.apply(
        "title",
        (value) => {
          field = value;
        },
        () => true,
      ),
      true,
    );
    assert.equal(String(field), "Review invoice EUR 1250.00");
    assert.equal(
      await model.apply(
        "notes",
        (value) => {
          field = value;
        },
        () => true,
      ),
      true,
    );
    assert.ok(field.includes(text));
    const before = field,
      version = edit;
    during = () => {
      edit++;
    };
    assert.equal(
      await model.apply(
        "title",
        (value) => {
          field = value;
        },
        () => edit === version,
      ),
      false,
    );
    assert.equal(String(field), before);
  } finally {
    model[Symbol.dispose]();
  }
});
