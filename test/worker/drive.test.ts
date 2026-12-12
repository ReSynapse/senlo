import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { createTestApp, mergeCookies } from "../support/app.ts";
import { journalEntries, outboxCount } from "../support/erasure-journal.ts";
import { afterPurgeDelay, retiredAt } from "../support/object-purge.ts";
import { purgeRetiredObjects } from "../../src/worker/object-purge.ts";
import { sweepDrive } from "../../src/worker/drive.ts";
import { replayStatements } from "../../src/worker/restore-replay.ts";
import { SERVICE_POLICY } from "../../src/core/contracts/service-policy.ts";
import type { DriveItem } from "../../src/core/contracts/drive.ts";

const MARKER = "drive-plaintext-marker-7f3a";
const DAY = 24 * 60 * 60 * 1000;
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** Owner and a second member of one workspace, plus a member of another. */
async function setup() {
  const t = await createTestApp();
  const owner = await t.signUp("drive-owner@example.test");
  const mate = await t.signUp("drive-mate@example.test");
  const foreign = await t.signUp("drive-foreign@example.test");
  const org = await t.env.DB.prepare(
    "SELECT m.organization_id AS id FROM member m JOIN user u ON u.id=m.user_id WHERE u.email=?",
  )
    .bind("drive-owner@example.test")
    .first<{ id: string }>();
  await t.env.DB.prepare(
    "INSERT INTO member(id,organization_id,user_id,role,created_at) SELECT ?,?,id,'member',? FROM user WHERE email=?",
  )
    .bind(crypto.randomUUID(), org!.id, Date.now(), "drive-mate@example.test")
    .run();
  const active = await t.request("/api/auth/organization/set-active", {
    cookie: mate.cookie,
    method: "POST",
    body: JSON.stringify({ organizationId: org!.id }),
  });
  assert.equal(active.status, 200, await active.clone().text());
  mate.cookie = mergeCookies(mate.cookie, active);
  const call = (cookie: string, path: string, method = "GET", body?: unknown) =>
    t.request(path, {
      cookie,
      method,
      ...(method === "GET" ? {} : { body: JSON.stringify(body ?? {}) }),
    });
  const json = async <T>(response: Response, status = 200) => {
    assert.equal(response.status, status, await response.clone().text());
    return (await response.json()) as T;
  };
  const folder = async (
    cookie: string,
    name: string,
    space = "personal",
    parentId: string | null = null,
  ) =>
    (
      await json<{ item: DriveItem }>(
        await call(cookie, "/api/drive/folders", "POST", {
          space,
          parentId,
          requestId: crypto.randomUUID(),
          name,
        }),
        201,
      )
    ).item;
  const declare = (
    cookie: string,
    bytes: Uint8Array,
    extra: Partial<{
      space: string;
      parentId: string | null;
      requestId: string;
      name: string;
    }> = {},
  ) =>
    call(cookie, "/api/drive/files", "POST", {
      space: "personal",
      parentId: null,
      requestId: crypto.randomUUID(),
      name: "notes.txt",
      type: "text/plain",
      size: bytes.length,
      sha256: sha(bytes),
      ...extra,
    });
  const put = (cookie: string, uploadId: string, bytes: Uint8Array) =>
    t.request(`/api/drive/uploads/${uploadId}`, {
      cookie,
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
      body: new Uint8Array(bytes),
    });
  const upload = async (cookie: string, bytes: Uint8Array, extra = {}) => {
    const { uploadId } = await json<{ uploadId: string }>(await declare(cookie, bytes, extra), 201);
    return (await json<{ item: DriveItem }>(await put(cookie, uploadId, bytes))).item;
  };
  const list = async (cookie: string, space = "personal", parentId?: string) =>
    (
      await json<{ items: DriveItem[]; path: { id: string; name: string }[] }>(
        await call(
          cookie,
          `/api/drive/items?space=${space}${parentId ? `&parentId=${parentId}` : ""}`,
        ),
      )
    ).items;
  return {
    ...t,
    owner,
    mate,
    foreign,
    orgId: org!.id,
    call,
    json,
    folder,
    declare,
    put,
    upload,
    list,
  };
}

test("Drive stores encrypted files, returns exact bytes and keeps personal space private", async () => {
  const t = await setup();
  try {
    assert.equal((await t.request("/api/drive/items?space=personal")).status, 401);
    const bytes = new TextEncoder().encode(`Quarterly plan ${MARKER}\n`);
    const created = await t.json<{ item: DriveItem; uploadId: string }>(
      await t.declare(t.owner.cookie, bytes),
      201,
    );
    assert.equal(created.item.state, "pending");
    // A pending file is not listed and cannot be downloaded.
    assert.deepEqual(await t.list(t.owner.cookie), []);
    assert.equal(
      (await t.call(t.owner.cookie, `/api/drive/items/${created.item.id}/content`)).status,
      404,
    );
    // Bytes that differ from the declaration are refused and nothing is stored.
    const wrong = await t.put(t.owner.cookie, created.uploadId, new TextEncoder().encode("other"));
    assert.equal(wrong.status, 422);
    assert.equal((await t.storedFiles.list({ prefix: "drive/" })).objects.length, 0);
    const item = (
      await t.json<{ item: DriveItem }>(await t.put(t.owner.cookie, created.uploadId, bytes))
    ).item;
    assert.equal(item.state, "ready");
    assert.equal(item.size, bytes.length);
    assert.equal(item.space, "personal");
    // Retrying the same upload is harmless.
    assert.equal((await t.put(t.owner.cookie, created.uploadId, bytes)).status, 200);
    const stored = (await t.storedFiles.list({ prefix: "drive/" })).objects;
    assert.equal(stored.length, 1);
    const raw = new Uint8Array(await (await t.storedFiles.get(stored[0]!.key))!.arrayBuffer());
    assert.equal(Buffer.from(raw).includes(MARKER), false, "stored bytes are ciphertext");
    const download = await t.call(t.owner.cookie, `/api/drive/items/${item.id}/content`);
    assert.equal(download.status, 200);
    assert.deepEqual(new Uint8Array(await download.arrayBuffer()), bytes);
    assert.equal(download.headers.get("content-type"), "application/octet-stream");
    assert.equal(download.headers.get("x-content-type-options"), "nosniff");
    assert.match(download.headers.get("content-disposition")!, /^attachment; filename="notes.txt"/);
    assert.match(download.headers.get("content-security-policy")!, /sandbox/);
    assert.match(download.headers.get("cache-control")!, /no-store/);
    assert.match(download.headers.get("etag")!, /^"[0-9a-f]{32}"$/);
    assert.ok(!download.headers.get("etag")!.includes(sha(bytes).slice(0, 32)));
    assert.equal(download.headers.get("content-length"), String(bytes.length));
    // A single range streams just those bytes from the encrypted file.
    const part = await t.request(`/api/drive/items/${item.id}/content`, {
      cookie: t.owner.cookie,
      headers: { range: "bytes=2-5" },
    });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get("content-range"), `bytes 2-5/${bytes.length}`);
    assert.deepEqual(new Uint8Array(await part.arrayBuffer()), bytes.subarray(2, 6));
    assert.deepEqual(
      (await t.list(t.owner.cookie)).map((entry) => entry.name),
      ["notes.txt"],
    );
    // Another member of the same workspace and another workspace see nothing.
    for (const cookie of [t.mate.cookie, t.foreign.cookie]) {
      assert.deepEqual(await t.list(cookie), []);
      for (const [path, method] of [
        [`/api/drive/items/${item.id}/content`, "GET"],
        [`/api/drive/items/${item.id}/trash`, "POST"],
        [`/api/drive/items/${item.id}`, "DELETE"],
      ] as const)
        assert.equal((await t.call(cookie, path, method)).status, 404, path);
      assert.equal(
        (await t.call(cookie, `/api/drive/items/${item.id}`, "PATCH", { name: "x" })).status,
        404,
      );
      assert.equal((await t.put(cookie, created.uploadId, bytes)).status, 404);
    }
    // Names never reach logs.
    assert.equal(JSON.stringify(t.logs).includes("notes.txt"), false);
    assert.equal(JSON.stringify(t.logs).includes(MARKER), false);
  } finally {
    await t.dispose();
  }
});

test("Drive shared space is visible to members and only admins change or delete its items", async () => {
  const t = await setup();
  try {
    const bytes = new TextEncoder().encode("<svg onload=alert(1)></svg>");
    const shared = await t.upload(t.mate.cookie, bytes, { space: "shared", name: "logo.svg" });
    assert.equal(shared.space, "shared");
    assert.deepEqual(
      (await t.list(t.owner.cookie, "shared")).map((entry) => entry.id),
      [shared.id],
    );
    assert.deepEqual(await t.list(t.foreign.cookie, "shared"), []);
    const download = await t.call(t.owner.cookie, `/api/drive/items/${shared.id}/content`);
    assert.equal(download.headers.get("content-type"), "application/octet-stream");
    assert.match(download.headers.get("content-disposition")!, /^attachment;/);
    // Members add to the shared space but cannot rename, move, trash or
    // restore its items, since Trash ends in the purge.
    const team = await t.folder(t.mate.cookie, "Team", "shared");
    const item = `/api/drive/items/${shared.id}`;
    for (const change of [{ name: "renamed.svg" }, { parentId: team.id }])
      assert.equal((await t.call(t.mate.cookie, item, "PATCH", change)).status, 403);
    assert.equal((await t.call(t.mate.cookie, `${item}/trash`, "POST")).status, 403);
    assert.equal(
      (await t.json<{ item: DriveItem }>(await t.call(t.owner.cookie, `${item}/trash`, "POST")))
        .item.trashedAt === null,
      false,
    );
    assert.equal((await t.call(t.mate.cookie, `${item}/restore`, "POST")).status, 403);
    assert.equal((await t.call(t.mate.cookie, item, "DELETE")).status, 403);
    // A member still manages their own files.
    const mine = await t.upload(t.mate.cookie, bytes, { name: "mine.svg" });
    await t.json(
      await t.call(t.mate.cookie, `/api/drive/items/${mine.id}`, "PATCH", { name: "mine2.svg" }),
    );
    await t.json(await t.call(t.mate.cookie, `/api/drive/items/${mine.id}/trash`, "POST"));
    await t.json(await t.call(t.owner.cookie, item, "DELETE"));
    assert.deepEqual(
      (await t.list(t.owner.cookie, "shared")).map((entry) => entry.id),
      [team.id],
    );
  } finally {
    await t.dispose();
  }
});

test("Drive folders nest, move without cycles and trash with their contents", async () => {
  const t = await setup();
  try {
    const projects = await t.folder(t.owner.cookie, "Projects");
    const inner = (
      await t.json<{ item: DriveItem }>(
        await t.call(t.owner.cookie, "/api/drive/folders", "POST", {
          space: "personal",
          parentId: projects.id,
          requestId: crypto.randomUUID(),
          name: "2026",
        }),
        201,
      )
    ).item;
    const file = await t.upload(t.owner.cookie, new TextEncoder().encode("a"), {
      parentId: inner.id,
      name: "a.txt",
    });
    const listed = await t.json<{ items: DriveItem[]; path: { name: string }[] }>(
      await t.call(t.owner.cookie, `/api/drive/items?space=personal&parentId=${inner.id}`),
    );
    assert.deepEqual(
      listed.path.map((crumb) => crumb.name),
      ["Projects", "2026"],
    );
    assert.deepEqual(
      listed.items.map((entry) => entry.name),
      ["a.txt"],
    );
    // Folders list before files.
    await t.upload(t.owner.cookie, new TextEncoder().encode("b"), { name: "Aardvark.txt" });
    assert.deepEqual(
      (await t.list(t.owner.cookie)).map((entry) => entry.name),
      ["Projects", "Aardvark.txt"],
    );
    // A folder cannot move into itself or its descendants, or into another space.
    for (const parentId of [projects.id, inner.id])
      assert.equal(
        (await t.call(t.owner.cookie, `/api/drive/items/${projects.id}`, "PATCH", { parentId }))
          .status,
        422,
      );
    const shared = await t.folder(t.owner.cookie, "Team", "shared");
    assert.equal(
      (
        await t.call(t.owner.cookie, `/api/drive/items/${file.id}`, "PATCH", {
          parentId: shared.id,
        })
      ).status,
      404,
    );
    // Invalid names are refused.
    assert.equal(
      (await t.call(t.owner.cookie, `/api/drive/items/${file.id}`, "PATCH", { name: "a/b" }))
        .status,
      422,
    );
    const renamed = await t.json<{ item: DriveItem }>(
      await t.call(t.owner.cookie, `/api/drive/items/${file.id}`, "PATCH", {
        name: "renamed.txt",
        parentId: null,
      }),
    );
    assert.equal(renamed.item.parentId, null);
    // Trashing a folder hides its contents.
    await t.call(t.owner.cookie, `/api/drive/items/${file.id}`, "PATCH", { parentId: inner.id });
    await t.json(await t.call(t.owner.cookie, `/api/drive/items/${projects.id}/trash`, "POST"));
    assert.equal((await t.call(t.owner.cookie, `/api/drive/items/${file.id}/content`)).status, 404);
    assert.equal(
      (await t.call(t.owner.cookie, `/api/drive/items?space=personal&parentId=${inner.id}`)).status,
      404,
    );
    const trash = await t.json<{ items: DriveItem[] }>(
      await t.call(t.owner.cookie, "/api/drive/trash?space=personal"),
    );
    assert.deepEqual(
      trash.items.map((entry) => entry.id),
      [projects.id],
    );
    // Delete forever needs Trash first and removes the subtree.
    assert.equal(
      (await t.call(t.owner.cookie, `/api/drive/items/${inner.id}`, "DELETE")).status,
      409,
    );
    await t.json(await t.call(t.owner.cookie, `/api/drive/items/${projects.id}/restore`, "POST"));
    assert.equal((await t.call(t.owner.cookie, `/api/drive/items/${file.id}/content`)).status, 200);
    await t.json(await t.call(t.owner.cookie, `/api/drive/items/${projects.id}/trash`, "POST"));
    const key = (await t.storedFiles.list({ prefix: "drive/" })).objects.map((o) => o.key);
    await t.json(await t.call(t.owner.cookie, `/api/drive/items/${projects.id}`, "DELETE"));
    const rows = await t.env.DB.prepare("SELECT count(*) AS n FROM drive_item WHERE id IN (?,?,?)")
      .bind(projects.id, inner.id, file.id)
      .first<{ n: number }>();
    assert.equal(rows!.n, 0);
    // Only the deleted file's bytes wait for the purge; Aardvark.txt stays live.
    const retired = [];
    for (const k of key) if ((await retiredAt(t.env, k)) !== null) retired.push(k);
    assert.equal(key.length, 2);
    assert.equal(retired.length, 1);
    // The deletion is journalled with identifiers only.
    assert.equal(await outboxCount(t.env), 0);
    const entry = (await journalEntries(t.env)).find((e) => e.kind === "drive_deleted");
    assert.deepEqual(entry?.subjects, [projects.id]);
    assert.equal(entry?.organizationId, t.orgId);
    assert.equal(JSON.stringify(entry).includes("Projects"), false);
  } finally {
    await t.dispose();
  }
});

test("Drive uploads count against the workspace quota before any bytes are stored", async () => {
  const t = await setup();
  try {
    await t.env.DB.prepare(
      "INSERT INTO drive_item(id,organization_id,owner_user_id,parent_id,kind,name,type,state,request_id,created_at,updated_at) VALUES('big',?,NULL,NULL,'file','big','', 'ready','big',0,0)",
    )
      .bind(t.orgId)
      .run();
    await t.env.DB.prepare(
      "INSERT INTO drive_version(id,organization_id,item_id,object_key,size,sha256,state,created_at) VALUES('bigv',?,'big','drive/bigv',?,?,'ready',0)",
    )
      .bind(t.orgId, SERVICE_POLICY.workspaceStorageBytes - 2, "0".repeat(64))
      .run();
    const refused = await t.declare(t.mate.cookie, new TextEncoder().encode("too big"));
    assert.equal(refused.status, 413);
    const rows = await t.env.DB.prepare(
      "SELECT count(*) AS n FROM drive_item WHERE id<>'big'",
    ).first<{ n: number }>();
    assert.equal(rows!.n, 0);
    assert.equal((await t.storedFiles.list({ prefix: "drive/" })).objects.length, 0);
  } finally {
    await t.dispose();
  }
});

test("Drive sweep removes old Trash and abandoned uploads; replay repeats a deletion", async () => {
  const t = await setup();
  try {
    const kept = await t.upload(t.owner.cookie, new TextEncoder().encode("kept"), {
      name: "kept.txt",
    });
    const old = await t.upload(t.owner.cookie, new TextEncoder().encode("old"), {
      name: "old.txt",
    });
    await t.json(await t.call(t.owner.cookie, `/api/drive/items/${old.id}/trash`, "POST"));
    const abandoned = await t.json<{ item: DriveItem }>(
      await t.declare(t.owner.cookie, new TextEncoder().encode("never")),
      201,
    );
    assert.equal(await sweepDrive(t.env), 0);
    assert.equal(await sweepDrive(t.env, Date.now() + 31 * DAY), 2);
    const left = (
      await t.env.DB.prepare("SELECT id FROM drive_item ORDER BY id").all<{ id: string }>()
    ).results.map((row) => row.id);
    assert.deepEqual(left, [kept.id]);
    assert.equal(left.includes(abandoned.item.id), false);
    // Replay of a journalled deletion removes the restored rows again.
    for (const step of replayStatements(
      {
        id: crypto.randomUUID(),
        kind: "drive_deleted",
        userId: null,
        organizationId: t.orgId,
        subjects: [kept.id],
        committedAt: Date.now(),
      },
      Date.now(),
    ))
      await t.env.DB.prepare(step.sql)
        .bind(...step.params)
        .run();
    assert.equal(
      (await t.env.DB.prepare("SELECT count(*) AS n FROM drive_item").first<{ n: number }>())!.n,
      0,
    );
    await purgeRetiredObjects(t.env, afterPurgeDelay(Date.now() + 31 * DAY));
    assert.deepEqual((await t.storedFiles.list({ prefix: "drive/" })).objects, []);
  } finally {
    await t.dispose();
  }
});

test("Drive saves a mail attachment by copying its checked bytes on the server", async () => {
  const t = await setup();
  try {
    const boxes = await t.json<{ mailboxes: { id: string }[] }>(
      await t.call(t.owner.cookie, "/api/mailboxes"),
    );
    const draft = await t.json<{ message: { id: string } }>(
      await t.call(t.owner.cookie, "/api/mail/drafts", "POST", {
        requestId: crypto.randomUUID(),
        mailboxId: boxes.mailboxes[0]!.id,
        to: "someone@example.test",
        subject: "Contract",
        text: "Attached.",
      }),
      201,
    );
    const bytes = new TextEncoder().encode(`signed contract ${MARKER}`);
    const attached = await t.json<{ attachment: { id: string } }>(
      await t.call(t.owner.cookie, `/api/mail/${draft.message.id}/attachments`, "POST", {
        filename: "contract.pdf",
        type: "application/pdf",
        content: Buffer.from(bytes).toString("base64"),
      }),
      201,
    );
    const body = {
      space: "shared",
      parentId: null,
      requestId: crypto.randomUUID(),
      mailId: draft.message.id,
      attachmentId: attached.attachment.id,
    };
    const saved = await t.json<{ item: DriveItem }>(
      await t.call(t.owner.cookie, "/api/drive/files/from-attachment", "POST", body),
      201,
    );
    assert.equal(saved.item.name, "contract.pdf");
    assert.equal(saved.item.type, "application/pdf");
    assert.equal(saved.item.space, "shared");
    assert.equal(saved.item.state, "ready");
    // A retry returns the same file; the shared space shows it to the other member.
    const again = await t.json<{ item: DriveItem }>(
      await t.call(t.owner.cookie, "/api/drive/files/from-attachment", "POST", body),
      201,
    );
    assert.equal(again.item.id, saved.item.id);
    assert.deepEqual(
      (await t.list(t.mate.cookie, "shared")).map((item) => item.id),
      [saved.item.id],
    );
    const download = await t.call(t.mate.cookie, `/api/drive/items/${saved.item.id}/content`);
    assert.deepEqual(new Uint8Array(await download.arrayBuffer()), bytes);
    // Another workspace cannot copy this workspace's attachment.
    assert.equal(
      (
        await t.call(t.foreign.cookie, "/api/drive/files/from-attachment", "POST", {
          ...body,
          requestId: crypto.randomUUID(),
          space: "personal",
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await t.call(t.owner.cookie, "/api/drive/files/from-attachment", "POST", {
          ...body,
          requestId: crypto.randomUUID(),
          attachmentId: crypto.randomUUID(),
        })
      ).status,
      404,
    );
  } finally {
    await t.dispose();
  }
});

test("Drive attaches a visible live file to a draft once and refuses oversized files first", async () => {
  const t = await setup();
  try {
    const boxes = await t.json<{ mailboxes: { id: string }[] }>(
      await t.call(t.owner.cookie, "/api/mailboxes"),
    );
    const draft = await t.json<{ message: { id: string } }>(
      await t.call(t.owner.cookie, "/api/mail/drafts", "POST", {
        requestId: crypto.randomUUID(),
        mailboxId: boxes.mailboxes[0]!.id,
        to: "someone@example.test",
        subject: "Plan",
        text: "Attached.",
      }),
      201,
    );
    const mailId = draft.message.id;
    const bytes = new TextEncoder().encode(`plan ${MARKER}`);
    const plan = await t.upload(t.owner.cookie, bytes, {
      name: "plan.pdf",
      type: "application/pdf",
    });
    const attach = (cookie: string, id: string, uploadId = crypto.randomUUID()) =>
      t.call(cookie, `/api/drive/items/${id}/attach`, "POST", { mailId, uploadId });
    const files = async () =>
      (
        await t.json<{ attachments: { id: string }[] }>(
          await t.call(t.owner.cookie, `/api/mail/${mailId}/attachments`),
        )
      ).attachments.map((file) => file.id);

    const uploadId = crypto.randomUUID();
    const first = await t.json<{
      attachment: { id: string; filename: string; type: string; size: number };
    }>(await attach(t.owner.cookie, plan.id, uploadId), 201);
    assert.deepEqual(
      { ...first.attachment, id: undefined },
      {
        id: undefined,
        filename: "plan.pdf",
        type: "application/pdf",
        size: bytes.length,
        disposition: "attachment",
        contentId: null,
      },
    );
    // A retry with the same upload ID returns the same attachment.
    const again = await t.json<{ attachment: { id: string } }>(
      await attach(t.owner.cookie, plan.id, uploadId),
      201,
    );
    assert.equal(again.attachment.id, first.attachment.id);
    assert.deepEqual(await files(), [first.attachment.id]);
    const read = await t.json<{ content: string }>(
      await t.call(t.owner.cookie, `/api/mail/${mailId}/attachments/${first.attachment.id}`),
    );
    assert.deepEqual(new Uint8Array(Buffer.from(read.content, "base64")), bytes);

    // Another member's personal file, another workspace and Trash are not found.
    const mine = await t.upload(t.mate.cookie, bytes, { name: "mate.txt" });
    assert.equal((await attach(t.owner.cookie, mine.id)).status, 404);
    assert.equal((await attach(t.foreign.cookie, plan.id)).status, 404);
    await t.json(await t.call(t.owner.cookie, `/api/drive/items/${plan.id}/trash`, "POST"));
    assert.equal((await attach(t.owner.cookie, plan.id)).status, 404);
    // A shared file from another member can be attached.
    const shared = await t.upload(t.mate.cookie, bytes, { space: "shared", name: "team.txt" });
    await t.json(await attach(t.owner.cookie, shared.id), 201);

    const big = await t.upload(t.owner.cookie, new Uint8Array(19 * 1024 * 1024), {
      name: "big.bin",
      type: "application/octet-stream",
    });
    const refused = await attach(t.owner.cookie, big.id);
    assert.equal(refused.status, 413);
    assert.match(await refused.text(), /25 MiB/);
    assert.equal((await files()).length, 2);
  } finally {
    await t.dispose();
  }
});
