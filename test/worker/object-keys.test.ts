import assert from "node:assert/strict";
import { test } from "node:test";
import { createTestD1 } from "../support/d1.ts";
import { encryptedObjectStore, ObjectEncryptionError } from "../../src/worker/object-encryption.ts";
import { createObjectKeyPort } from "../../src/worker/object-keys.ts";

const ring = Buffer.alloc(32, 21).toString("base64"),
  otherRing = Buffer.alloc(32, 22).toString("base64");

async function setup() {
  const t = await createTestD1();
  const now = Date.now();
  for (const id of ["org-1", "org-2"])
    await t.db
      .prepare("INSERT INTO organization (id, name, slug, created_at) VALUES (?, ?, ?, ?)")
      .bind(id, id, id, now)
      .run();
  return t;
}

test("the first write creates one wrapped key per workspace, even when concurrent", async (context) => {
  const t = await setup();
  context.after(t.dispose);
  const ports = [createObjectKeyPort(t.db, ring), createObjectKeyPort(t.db, ring)];
  const keys = await Promise.all([...ports, ...ports].map((port) => port.current("org-1")));
  assert.deepEqual(
    keys.map((key) => key.version),
    [1, 1, 1, 1],
  );
  const rows = await t.db
    .prepare("SELECT organization_id, version, wrapped_key FROM workspace_object_key")
    .all<{ organization_id: string; version: number; wrapped_key: string }>();
  assert.equal(rows.results.length, 1);
  assert.match(rows.results[0]!.wrapped_key, /^v1\./);
  // Every writer encrypts under the committed key, so all of them can read.
  const store = (index: number) =>
    encryptedObjectStore(t.filesBucket, ports[index]!, { strict: true });
  await store(0).put("attachments/a", "shared", { customMetadata: { "senlo-org": "org-1" } });
  assert.equal(await (await store(1).get("attachments/a"))!.text(), "shared");
});

test("workspaces use separate keys and a wrong ring cannot open them", async (context) => {
  const t = await setup();
  context.after(t.dispose);
  const port = createObjectKeyPort(t.db, ring);
  const store = encryptedObjectStore(t.filesBucket, port, { strict: true });
  await store.put("attachments/one", "one", { customMetadata: { "senlo-org": "org-1" } });
  await store.put("attachments/two", "two", { customMetadata: { "senlo-org": "org-2" } });
  assert.equal(
    (await t.db.prepare("SELECT count(*) AS n FROM workspace_object_key").first<{ n: number }>())!
      .n,
    2,
  );
  const wrong = encryptedObjectStore(t.filesBucket, createObjectKeyPort(t.db, otherRing), {
    strict: true,
  });
  await assert.rejects(wrong.get("attachments/one"), ObjectEncryptionError);
  // The ring can rotate: a new current key still opens the old wraps.
  const rotated = encryptedObjectStore(
    t.filesBucket,
    createObjectKeyPort(t.db, `2:${otherRing},1:${ring}`),
    { strict: true },
  );
  assert.equal(await (await rotated.get("attachments/two"))!.text(), "two");
  assert.throws(() => createObjectKeyPort(t.db, "short"), ObjectEncryptionError);
});

test("deleting a workspace deletes its keys and leaves its files unreadable", async (context) => {
  const t = await setup();
  context.after(t.dispose);
  const store = encryptedObjectStore(t.filesBucket, createObjectKeyPort(t.db, ring), {
    strict: true,
  });
  await store.put("originals/kept", "survives", { customMetadata: { "senlo-org": "org-2" } });
  await store.put("originals/shredded", "gone", { customMetadata: { "senlo-org": "org-1" } });
  await t.db.prepare("DELETE FROM organization WHERE id = 'org-1'").run();
  assert.equal(
    (await t.db
      .prepare("SELECT count(*) AS n FROM workspace_object_key WHERE organization_id = 'org-1'")
      .first<{ n: number }>())!.n,
    0,
  );
  // A fresh store has no cached key, as after a restart.
  const fresh = encryptedObjectStore(t.filesBucket, createObjectKeyPort(t.db, ring), {
    strict: true,
  });
  await assert.rejects(fresh.get("originals/shredded"), ObjectEncryptionError);
  assert.equal(await (await fresh.get("originals/kept"))!.text(), "survives");
});
