import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createTestApp } from "../support/app.ts";
import { createDb } from "../../src/worker/db/client.ts";
import {
  mailAttachment,
  mailbox,
  mailSourceFile,
  mailSourceJob,
  mailSourcePart,
} from "../../src/worker/db/schema/index.ts";
import { workspaceObject } from "../../src/worker/object-encryption.ts";
import {
  PURGE_DELAY_MS,
  purgeRetiredObjects,
  retireKeys,
  retireUnreferenced,
} from "../../src/worker/object-purge.ts";
import { workspaceStorage } from "../../src/worker/storage-quota.ts";
import { afterPurgeDelay, retiredAt } from "../support/object-purge.ts";

async function setup() {
  const t = await createTestApp(),
    owner = await t.signUp("purge-owner@example.test");
  await t.request("/api/mailboxes", { cookie: owner.cookie });
  const db = createDb(t.env.DB);
  const [box] = await db.select().from(mailbox);
  const orgId = box!.organizationId;
  const put = (key: string) =>
    t.env.MAIL_FILES!.put(key, new Uint8Array([1, 2, 3]), {
      customMetadata: workspaceObject(orgId),
    });
  const attach = (objectKey: string, size = 3) =>
    db.insert(mailAttachment).values({
      id: crypto.randomUUID(),
      organizationId: orgId,
      objectKey,
      filename: "file.bin",
      disposition: "attachment",
      type: "application/octet-stream",
      size,
      sha256: "0".repeat(64),
      state: "ready",
      mailId: null,
      createdAt: Date.now(),
    });
  return { t, db, orgId, put, attach };
}

test("retired bytes wait 31 days, then go only while nothing references them", async () => {
  const { t, put, attach } = await setup();
  try {
    const bucket = t.env.MAIL_FILES!,
      now = Date.now();
    const gone = `attachments/${crypto.randomUUID()}`,
      relived = `attachments/${crypto.randomUUID()}`;
    for (const key of [gone, relived]) await put(key);
    await t.env.DB.batch([retireKeys(t.env.DB, [gone, relived], now)]);
    // A restored reference makes the key live again.
    await attach(relived);
    assert.deepEqual(await purgeRetiredObjects(t.env, now + PURGE_DELAY_MS - 1), {
      purged: 0,
      kept: 0,
    });
    assert.deepEqual(await purgeRetiredObjects(t.env, now + PURGE_DELAY_MS), {
      purged: 1,
      kept: 1,
    });
    assert.equal(await bucket.head(gone), null);
    assert.ok(await bucket.head(relived));
    assert.equal(await retiredAt(t.env, gone), null);
    // The live key left the list; releasing it again starts a fresh delay.
    assert.equal(await retiredAt(t.env, relived), null);
    // Repeating finds nothing due and deletes nothing.
    assert.deepEqual(await purgeRetiredObjects(t.env, now + PURGE_DELAY_MS), {
      purged: 0,
      kept: 0,
    });
  } finally {
    await t.dispose();
  }
});

test("an owner row keeps a private journal object even after its key was retired", async () => {
  const { t, db, orgId, put } = await setup();
  try {
    const [box] = await db.select().from(mailbox);
    const now = Date.now(),
      created = new Date().toISOString(),
      jobId = crypto.randomUUID(),
      fileId = crypto.randomUUID(),
      partId = crypto.randomUUID(),
      key = `mail-source/${partId}/1`;
    await db.insert(mailSourceJob).values({
      id: jobId,
      organizationId: orgId,
      mailboxId: box!.id,
      name: "Source",
      root: "export",
      inventoryHash: "0".repeat(64),
      createdAt: created,
    });
    await db.insert(mailSourceFile).values({
      id: fileId,
      organizationId: orgId,
      jobId,
      ordinal: 0,
      path: '"a.eml"',
      pathKey: "a",
      size: 1,
      sha256: "0".repeat(64),
      lastModified: 0,
      chunks: 1,
      createdAt: created,
    });
    await db.insert(mailSourcePart).values({
      id: partId,
      organizationId: orgId,
      fileId,
      index: 0,
      chunks: "[]",
      createdAt: created,
    });
    await put(key);
    // As after a restore that brought the owner back with a stale purge row.
    await t.env.DB.batch([retireKeys(t.env.DB, [key], now)]);
    assert.deepEqual(await purgeRetiredObjects(t.env, afterPurgeDelay(now)), {
      purged: 0,
      kept: 1,
    });
    assert.ok(await t.env.MAIL_FILES!.head(key));
    assert.equal(await retireUnreferenced(t.env.DB, [key], now), 0);
    await db.delete(mailSourceJob);
    assert.equal(await retireUnreferenced(t.env.DB, [key], now), 1);
    assert.equal((await purgeRetiredObjects(t.env, afterPurgeDelay(now))).purged, 1);
    assert.equal(await t.env.MAIL_FILES!.head(key), null);
  } finally {
    await t.dispose();
  }
});

test("release keeps the later retirement time; orphan discovery never postpones a purge", async () => {
  const { t, put, attach } = await setup();
  try {
    const key = `attachments/${crypto.randomUUID()}`,
      referenced = `attachments/${crypto.randomUUID()}`;
    await put(key);
    await put(referenced);
    await attach(referenced);
    await t.env.DB.batch([retireKeys(t.env.DB, [key], 2_000)]);
    await t.env.DB.batch([retireKeys(t.env.DB, [key], 1_000)]);
    assert.equal(await retiredAt(t.env, key), 2_000);
    await t.env.DB.batch([retireKeys(t.env.DB, [key], 3_000)]);
    assert.equal(await retiredAt(t.env, key), 3_000);
    assert.equal(await retireUnreferenced(t.env.DB, [key, referenced], 9_000), 0);
    assert.equal(await retiredAt(t.env, key), 3_000);
    // A referenced key is never retired by discovery.
    assert.equal(await retiredAt(t.env, referenced), null);
  } finally {
    await t.dispose();
  }
});

test("the purge is bounded per run and resumes on the next run", async () => {
  const { t } = await setup();
  try {
    const keys = Array.from({ length: 1_050 }, (_, n) => `attachments/purge-${n}`);
    for (let n = 0; n < keys.length; n += 100)
      await t.env.DB.batch([retireKeys(t.env.DB, keys.slice(n, n + 100), 1_000 + n)]);
    const first = await purgeRetiredObjects(t.env, afterPurgeDelay(1_000));
    assert.equal(first.purged, 1_000);
    const left = await t.env.DB.prepare("SELECT count(*) AS n FROM object_purge").first<{
      n: number;
    }>();
    assert.equal(left!.n, 50);
    assert.equal((await purgeRetiredObjects(t.env, afterPurgeDelay(1_000))).purged, 50);
  } finally {
    await t.dispose();
  }
});

test("retired bytes do not count against the workspace storage quota", async () => {
  const { t, orgId, put, attach } = await setup();
  try {
    const key = `attachments/${crypto.randomUUID()}`;
    await put(key);
    await attach(key, 4_000);
    const before = (await workspaceStorage(t.env, orgId)).usedBytes;
    await t.env.DB.batch([
      retireKeys(t.env.DB, [key], Date.now()),
      t.env.DB.prepare("DELETE FROM mail_attachment WHERE object_key=?").bind(key),
    ]);
    assert.equal((await workspaceStorage(t.env, orgId)).usedBytes, before - 4_000);
    assert.ok(await t.env.MAIL_FILES!.head(key));
  } finally {
    await t.dispose();
  }
});

test("no worker code deletes a stored file directly (ADR 0157)", () => {
  const root = join(import.meta.dirname, "../../src/worker");
  const files = (readdirSync(root, { recursive: true }) as string[]).filter((file) =>
    file.endsWith(".ts"),
  );
  // Only the purge deletes MAIL_FILES objects; the captured providers own
  // development-only `dev/` fixtures that no D1 row references.
  const allowed = new Set(["object-purge.ts", "notion-captured.ts"]);
  const direct = /(MAIL_FILES|[Bb]ucket(\([^)]*\))?|store|live\(env\))\??\.delete\(/;
  const found = files.flatMap((file) =>
    readFileSync(join(root, file), "utf8")
      .split("\n")
      .filter((line) => direct.test(line))
      .map(() => file),
  );
  assert.deepEqual(
    found.filter((file) => !allowed.has(file)),
    [],
  );
  assert.ok(found.includes("object-purge.ts"));
});
