import assert from "node:assert/strict";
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
import { sweepAttachments } from "../../src/worker/attachments.ts";
import { sweepPrivateObjects } from "../../src/worker/private-object-sweep.ts";
import { workspaceObject } from "../../src/worker/object-encryption.ts";
import { purgeRetiredObjects } from "../../src/worker/object-purge.ts";
import { afterPurgeDelay, retiredAt } from "../support/object-purge.ts";

const day = 24 * 60 * 60 * 1000;

test("private import/source objects are removed only after their owner and every key reference are gone", async () => {
  const t = await createTestApp(),
    owner = await t.signUp("sweep-owner@example.test");
  try {
    await t.request("/api/mailboxes", { cookie: owner.cookie });
    const db = createDb(t.env.DB),
      bucket = t.env.MAIL_FILES!;
    const [box] = await db.select().from(mailbox);
    const orgId = box!.organizationId,
      now = new Date().toISOString();
    // A live source journal part keeps its raw chunk.
    const jobId = crypto.randomUUID(),
      fileId = crypto.randomUUID(),
      partId = crypto.randomUUID();
    await db.insert(mailSourceJob).values({
      id: jobId,
      organizationId: orgId,
      mailboxId: box!.id,
      name: "Source",
      root: "export",
      inventoryHash: "0".repeat(64),
      createdAt: now,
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
      createdAt: now,
    });
    await db.insert(mailSourcePart).values({
      id: partId,
      organizationId: orgId,
      fileId,
      index: 0,
      chunks: "[]",
      createdAt: now,
    });
    const orphan = () => crypto.randomUUID();
    const referencedSealed = `mail-import-v2/sealed/${orphan()}/${orphan()}`;
    await db.insert(mailAttachment).values({
      id: crypto.randomUUID(),
      organizationId: orgId,
      objectKey: referencedSealed,
      filename: "kept.bin",
      disposition: "attachment",
      type: "application/octet-stream",
      size: 1,
      sha256: "0".repeat(64),
      state: "ready",
      mailId: null,
      createdAt: Date.now(),
    });
    // A live Drive version keeps its bytes; a version row gone with its
    // workspace or account, or swept before a late upload, leaves them orphaned.
    const driveItemId = crypto.randomUUID(),
      driveVersionId = crypto.randomUUID();
    await t.env.DB.batch([
      t.env.DB.prepare(
        "INSERT INTO drive_item(id,organization_id,kind,name,state,current_version_id,request_id,created_at,updated_at) VALUES(?,?,'file','kept.txt','ready',?,?,0,0)",
      ).bind(driveItemId, orgId, driveVersionId, crypto.randomUUID()),
      t.env.DB.prepare(
        "INSERT INTO drive_version(id,organization_id,item_id,object_key,size,sha256,state,created_at) VALUES(?,?,?,?,1,'','ready',0)",
      ).bind(driveVersionId, orgId, driveItemId, `drive/${driveVersionId}`),
    ]);
    const kept = [`mail-source/${partId}/1`, referencedSealed, `drive/${driveVersionId}`];
    const removed = [
      `mail-import-v2/chunks/${orphan()}/1`,
      `mail-import-v2/sealed/${orphan()}/${orphan()}`,
      `mail-source/${orphan()}/1`,
      `mail-source-item/${orphan()}/1`,
      `source-mapping-execution/${orphan()}/proton-metadata-stack/${"a".repeat(64)}`,
      `drive/${orphan()}`,
    ];
    for (const key of [...kept, ...removed])
      await bucket.put(key, new Uint8Array([1]), { customMetadata: workspaceObject(orgId) });
    // Recent objects keep a grace period even without an owner.
    assert.equal(await sweepPrivateObjects(t.env), 0);
    for (const key of [...kept, ...removed]) assert.ok(await bucket.head(key), key);
    assert.equal(await sweepPrivateObjects(t.env, Date.now() + 2 * day), removed.length);
    // Orphans are retired, not deleted; a repeated listing keeps the first time.
    for (const key of [...kept, ...removed]) assert.ok(await bucket.head(key), key);
    for (const key of kept) assert.equal(await retiredAt(t.env, key), null, key);
    const first = await retiredAt(t.env, removed[0]!);
    assert.ok(first);
    assert.equal(await sweepPrivateObjects(t.env, Date.now() + 3 * day), 0);
    assert.equal(await retiredAt(t.env, removed[0]!), first);
    await purgeRetiredObjects(t.env, afterPurgeDelay(Date.now() + 2 * day));
    for (const key of kept) assert.ok(await bucket.head(key), key);
    for (const key of removed) assert.equal(await bucket.head(key), null, key);
    // A released import attachment row leaves its bytes for the reference-checked sweep.
    await sweepAttachments(t.env);
    assert.ok(await bucket.head(referencedSealed));
    assert.equal((await db.select().from(mailAttachment)).length, 0);
    assert.equal(await sweepPrivateObjects(t.env, Date.now() + 2 * day), 1);
    await purgeRetiredObjects(t.env, afterPurgeDelay(Date.now() + 2 * day));
    assert.equal(await bucket.head(referencedSealed), null);
    assert.ok(await bucket.head(`mail-source/${partId}/1`));
  } finally {
    await t.dispose();
  }
});
