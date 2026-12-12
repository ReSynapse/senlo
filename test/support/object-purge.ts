import assert from "node:assert/strict";
import { PURGE_DELAY_MS, purgeRetiredObjects } from "../../src/worker/object-purge.ts";
import type { AppBindings } from "../../src/worker/env.ts";

/** A time after which the delayed purge (ADR 0157) deletes anything retired now. */
export const afterPurgeDelay = (from = Date.now()) =>
  from + PURGE_DELAY_MS + 2 * 24 * 60 * 60 * 1000;

export async function retiredAt(env: AppBindings, key: string) {
  const row = await env.DB.prepare("SELECT retired_at FROM object_purge WHERE object_key=?")
    .bind(key)
    .first<{ retired_at: number }>();
  return row?.retired_at ?? null;
}

/** Retired bytes stay readable until the purge delay passes, then go. */
export async function assertRetiredThenPurged(env: AppBindings, prefix?: string) {
  const list = async () =>
    (await env.MAIL_FILES!.list(prefix ? { prefix } : {})).objects.map((object) => object.key);
  for (const key of await list()) assert.notEqual(await retiredAt(env, key), null, key);
  await purgeRetiredObjects(env, afterPurgeDelay());
  assert.deepEqual(await list(), []);
}
