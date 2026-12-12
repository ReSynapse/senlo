import assert from "node:assert/strict";
import type { AppBindings } from "../../src/worker/env.ts";
import type { ErasureEntry } from "../../src/worker/erasure-journal.ts";

/** Every flushed journal entry, oldest first. Each body is identifier-only. */
export async function journalEntries(env: AppBindings) {
  const bucket = env.ERASURE_JOURNAL!;
  const listed = await bucket.list({ prefix: "v1/" });
  const entries: (ErasureEntry & { v: number })[] = [];
  for (const object of listed.objects) {
    const text = await (await bucket.get(object.key))!.text();
    assert.doesNotMatch(text, /@/, "journal entries never hold addresses");
    entries.push(JSON.parse(text) as ErasureEntry & { v: number });
  }
  return entries;
}

export async function outboxCount(env: AppBindings) {
  const row = await env.DB.prepare("SELECT count(*) AS n FROM erasure_outbox").first<{
    n: number;
  }>();
  return row?.n ?? 0;
}
