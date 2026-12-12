import { sql } from "drizzle-orm";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { HTTPException } from "hono/http-exception";
import {
  attachmentFilename,
  attachmentType,
  EMAIL_ATTACHMENT_LIMIT,
  MAX_ATTACHMENT_BYTES,
} from "../core/contracts/attachments.ts";
import {
  driveName,
  MAX_DRIVE_UPLOAD_BYTES,
  DRIVE_KEPT_VERSIONS,
  DRIVE_PAGE_ITEMS,
  DRIVE_SEARCH_RESULTS,
  DRIVE_TRASH_DAYS,
  type DriveItem,
  type DriveSpace,
} from "../core/contracts/drive.ts";
import { attachDraftFile, attachmentBytes, attachmentRows, fileBucket } from "./attachments.ts";
import type { AppBindings } from "./env.ts";
import { erasureEntry, flushAfterCommit, journalStatement } from "./erasure-journal.ts";
import { contentDigest } from "./mail-transfer.ts";
import { workspaceObject } from "./object-encryption.ts";
import { RETIRE_CONFLICT } from "./object-purge.ts";
import { assertLiveService } from "./recovery-mode.ts";
import { driveDeletion } from "./restore-replay.ts";
import { assertStorageAvailable, quotaCheckedSize, quotaRefusal } from "./storage-quota.ts";
import { storedFileDownload, type DownloadRequest } from "./file-download.ts";
import { withTypeExtension } from "../core/mail-file-metadata.ts";

const dialect = new SQLiteSyncDialect();

/** Reserves a pending version unless the workspace quota would be exceeded,
 * checked in the same statement (`quotaCheckedSize`), so parallel uploads
 * cannot all pass a separate check. Inserts nothing for an item outside the workspace. */
function versionInsert(
  env: AppBindings,
  actor: DriveActor,
  version: {
    id: string;
    itemId: string;
    size: number;
    sha256: string;
    requestId: string;
    at: number;
  },
) {
  const admitted = sql`EXISTS (SELECT 1 FROM drive_version WHERE organization_id=${actor.orgId} AND request_id=${version.requestId})`;
  const query =
    dialect.sqlToQuery(sql`INSERT INTO drive_version(id,organization_id,item_id,object_key,size,sha256,state,request_id,created_by,created_at)
    SELECT ${version.id},organization_id,id,${`drive/${version.id}`},${quotaCheckedSize(actor.orgId, version.size, admitted)},
      ${version.sha256},'pending',${version.requestId},${actor.userId},${version.at}
    FROM drive_item WHERE id=${version.itemId} AND organization_id=${actor.orgId}
    ON CONFLICT(organization_id,request_id) DO NOTHING`);
  return env.DB.prepare(query.sql).bind(...query.params);
}

/** A batch whose version insert the quota refused fails as a definite 413. */
async function reserving<T>(write: Promise<T>) {
  try {
    return await write;
  } catch (error) {
    throw quotaRefusal(error, "drive_version.size") ?? error;
  }
}

/** Who is asking: the verified membership, never client input. */
export interface DriveActor {
  orgId: string;
  userId: string;
  admin: boolean;
}

/** A file abandoned before its bytes arrived is removed after a day. */
const PENDING_MS = 24 * 60 * 60 * 1000;
const TRASH_MS = DRIVE_TRASH_DAYS * 24 * 60 * 60 * 1000;
const SWEEP_LIMIT = 50;

const SELECT = `SELECT i.id,i.kind,i.name,i.type,i.owner_user_id,i.parent_id,i.state,
  i.created_at,i.updated_at,i.trashed_at,v.size FROM drive_item i
  LEFT JOIN drive_version v ON v.id=i.current_version_id AND v.state='ready'`;
/** Binds org, user: the workspace's shared items and the caller's own. */
const VISIBLE = "i.organization_id=? AND (i.owner_user_id IS NULL OR i.owner_user_id=?)";

interface Row {
  id: string;
  kind: "folder" | "file";
  name: string;
  type: string;
  owner_user_id: string | null;
  parent_id: string | null;
  state: "pending" | "ready";
  created_at: number;
  updated_at: number;
  trashed_at: number | null;
  size: number | null;
}
const iso = (ms: number) => new Date(ms).toISOString();
function item(row: Row): DriveItem {
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    type: row.type,
    size: row.kind === "file" ? row.size : null,
    space: row.owner_user_id === null ? "shared" : "personal",
    parentId: row.parent_id,
    state: row.state,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    trashedAt: row.trashed_at === null ? null : iso(row.trashed_at),
  };
}
const notFound = () => new HTTPException(404, { message: "File not found." });
/** Admins manage the shared space: members add files, folders and versions
 * there, but only owners and admins rename, move, trash or restore its items. */
function assertManages(actor: DriveActor, row: Pick<Row, "owner_user_id">) {
  if (row.owner_user_id === null && !actor.admin)
    throw new HTTPException(403, { message: "Only owners and admins can change shared files." });
}
const owner = (actor: DriveActor, space: DriveSpace) =>
  space === "personal" ? actor.userId : null;

async function find(env: AppBindings, actor: DriveActor, id: string) {
  const row = await env.DB.prepare(`${SELECT} WHERE i.id=? AND ${VISIBLE}`)
    .bind(id, actor.orgId, actor.userId)
    .first<Row>();
  if (!row) throw notFound();
  return row;
}

/** Folders from the space root down to `id`, and whether any is in Trash. */
async function ancestry(env: AppBindings, actor: DriveActor, id: string) {
  const rows = (
    await env.DB.prepare(
      `WITH RECURSIVE up(id,parent_id,name,trashed_at,depth) AS (
        SELECT id,parent_id,name,trashed_at,0 FROM drive_item WHERE id=?1 AND organization_id=?2
        UNION ALL SELECT d.id,d.parent_id,d.name,d.trashed_at,up.depth+1 FROM drive_item d
        JOIN up ON d.id=up.parent_id WHERE d.organization_id=?2 AND up.depth<64)
      SELECT id,name,trashed_at FROM up ORDER BY depth DESC`,
    )
      .bind(id, actor.orgId)
      .all<{ id: string; name: string; trashed_at: number | null }>()
  ).results;
  return { chain: rows, trashed: rows.some((row) => row.trashed_at !== null) };
}

/** A live folder the caller can place items in, in the given owner's space. */
async function liveFolder(
  env: AppBindings,
  actor: DriveActor,
  id: string,
  ownerUserId: string | null,
) {
  const folder = await find(env, actor, id).catch(() => {
    throw new HTTPException(404, { message: "Folder not found." });
  });
  const { chain, trashed } = await ancestry(env, actor, id);
  if (folder.kind !== "folder" || folder.owner_user_id !== ownerUserId || trashed)
    throw new HTTPException(404, { message: "Folder not found." });
  return chain;
}

export async function listDriveFolder(
  env: AppBindings,
  actor: DriveActor,
  space: DriveSpace,
  parentId: string | undefined,
) {
  const path = parentId
    ? (await liveFolder(env, actor, parentId, owner(actor, space))).map(({ id, name }) => ({
        id,
        name,
      }))
    : [];
  const rows = (
    await env.DB.prepare(
      `${SELECT} WHERE ${VISIBLE} AND i.owner_user_id IS ? AND i.parent_id IS ? AND i.trashed_at IS NULL
      AND i.state='ready' ORDER BY i.kind='file', i.name COLLATE NOCASE, i.id LIMIT ?`,
    )
      .bind(actor.orgId, actor.userId, owner(actor, space), parentId ?? null, DRIVE_PAGE_ITEMS)
      .all<Row>()
  ).results;
  return { items: rows.map(item), path };
}

/** Trashed items, each with everything beneath it. */
export async function listDriveTrash(env: AppBindings, actor: DriveActor, space: DriveSpace) {
  const rows = (
    await env.DB.prepare(
      `${SELECT} WHERE ${VISIBLE} AND i.owner_user_id IS ? AND i.trashed_at IS NOT NULL
      ORDER BY i.trashed_at DESC, i.id LIMIT ?`,
    )
      .bind(actor.orgId, actor.userId, owner(actor, space), DRIVE_PAGE_ITEMS)
      .all<Row>()
  ).results;
  return { items: rows.map(item) };
}

/** Name matches in one space, walking down from its root so anything inside
 * a trashed folder stays hidden. Matching ignores ASCII case. */
export async function searchDrive(
  env: AppBindings,
  actor: DriveActor,
  space: DriveSpace,
  query: string,
) {
  const pattern = `%${query.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
  const rows = (
    await env.DB.prepare(
      `WITH RECURSIVE live(id) AS (
        SELECT id FROM drive_item WHERE organization_id=?1 AND owner_user_id IS ?2
          AND parent_id IS NULL AND trashed_at IS NULL AND state='ready'
        UNION SELECT d.id FROM drive_item d JOIN live ON d.parent_id=live.id
          WHERE d.organization_id=?1 AND d.owner_user_id IS ?2 AND d.trashed_at IS NULL
          AND d.state='ready')
      ${SELECT} JOIN live ON live.id=i.id WHERE i.name LIKE ?3 ESCAPE '\\'
      ORDER BY i.kind='file', i.name COLLATE NOCASE, i.id LIMIT ?4`,
    )
      .bind(actor.orgId, owner(actor, space), pattern, DRIVE_SEARCH_RESULTS)
      .all<Row>()
  ).results;
  return { items: rows.map(item) };
}

interface Placement {
  space: DriveSpace;
  parentId: string | null;
  requestId: string;
  name: string;
}

/** A retried create returns the committed item; the same request ID with
 * different input is a conflict, never a second item. */
async function replay(env: AppBindings, actor: DriveActor, input: Placement, kind: Row["kind"]) {
  const row = await env.DB.prepare(`${SELECT} WHERE i.organization_id=? AND i.request_id=?`)
    .bind(actor.orgId, input.requestId)
    .first<Row>();
  if (!row) return null;
  if (
    row.kind !== kind ||
    row.owner_user_id !== owner(actor, input.space) ||
    row.parent_id !== input.parentId ||
    row.name !== input.name
  )
    throw new HTTPException(409, { message: "This request was already used for another item." });
  return row;
}

export async function createDriveFolder(env: AppBindings, actor: DriveActor, input: Placement) {
  assertLiveService(env);
  const existing = await replay(env, actor, input, "folder");
  if (existing) return item(existing);
  const ownerUserId = owner(actor, input.space);
  if (input.parentId) await liveFolder(env, actor, input.parentId, ownerUserId);
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO drive_item(id,organization_id,owner_user_id,parent_id,kind,name,type,state,request_id,created_by,created_at,updated_at)
    VALUES(?,?,?,?,'folder',?,'','ready',?,?,?,?) ON CONFLICT(organization_id,request_id) DO NOTHING`,
  )
    .bind(
      crypto.randomUUID(),
      actor.orgId,
      ownerUserId,
      input.parentId,
      input.name,
      input.requestId,
      actor.userId,
      now,
      now,
    )
    .run();
  return item((await replay(env, actor, input, "folder"))!);
}

/** The version a request reserved for `itemId`. The same request ID with
 * other content, or for another file, is a conflict. */
async function reservedVersion(
  env: AppBindings,
  actor: DriveActor,
  itemId: string,
  input: { requestId: string; size: number; sha256: string },
) {
  const version = await env.DB.prepare(
    "SELECT id,item_id,size,sha256 FROM drive_version WHERE organization_id=? AND request_id=?",
  )
    .bind(actor.orgId, input.requestId)
    .first<{ id: string; item_id: string; size: number; sha256: string }>();
  if (
    !version ||
    version.item_id !== itemId ||
    version.size !== input.size ||
    version.sha256 !== input.sha256
  )
    throw new HTTPException(409, { message: "This request was already used for another file." });
  return version.id;
}

/** Reserves a file and its first version. Its declared size counts against
 * the workspace quota from here, before any bytes arrive. */
export async function createDriveFile(
  env: AppBindings,
  actor: DriveActor,
  input: Placement & { type: string; size: number; sha256: string },
) {
  assertLiveService(env);
  const uploadOf = async (row: Row) => ({
    item: item(row),
    uploadId: await reservedVersion(env, actor, row.id, input),
  });
  const existing = await replay(env, actor, input, "file");
  if (existing) return uploadOf(existing);
  const ownerUserId = owner(actor, input.space);
  if (input.parentId) await liveFolder(env, actor, input.parentId, ownerUserId);
  await assertStorageAvailable(env, actor.orgId, input.size);
  const itemId = crypto.randomUUID(),
    versionId = crypto.randomUUID(),
    now = Date.now();
  await reserving(
    env.DB.batch([
      env.DB.prepare(
        `INSERT INTO drive_item(id,organization_id,owner_user_id,parent_id,kind,name,type,state,request_id,created_by,created_at,updated_at)
      VALUES(?,?,?,?,'file',?,?,'pending',?,?,?,?) ON CONFLICT(organization_id,request_id) DO NOTHING`,
      ).bind(
        itemId,
        actor.orgId,
        ownerUserId,
        input.parentId,
        input.name,
        input.type,
        input.requestId,
        actor.userId,
        now,
        now,
      ),
      // Only the request's own new item gets a version; a lost race inserts none.
      versionInsert(env, actor, {
        id: versionId,
        itemId,
        size: input.size,
        sha256: input.sha256,
        requestId: input.requestId,
        at: now,
      }),
    ]),
  );
  return uploadOf((await replay(env, actor, input, "file"))!);
}

/** Binds item, org, time: retires and removes ready versions beyond the newest
 * kept ones, never the current version. Pruning is housekeeping, not journalled. */
const PRUNED = `FROM drive_version WHERE item_id=?1 AND organization_id=?2 AND state='ready'
  AND id IS NOT (SELECT current_version_id FROM drive_item WHERE id=?1 AND organization_id=?2)
  AND id NOT IN (SELECT id FROM drive_version WHERE item_id=?1 AND organization_id=?2 AND state='ready'
    ORDER BY created_at DESC, id DESC LIMIT ${DRIVE_KEPT_VERSIONS})`;

/** Stores a reserved version's bytes once they match its declared size and
 * digest, then makes it current unless a newer version already is. Retrying
 * is harmless. */
export async function uploadDriveContent(
  env: AppBindings,
  actor: DriveActor,
  versionId: string,
  bytes: Uint8Array,
) {
  const version = await env.DB.prepare(
    `SELECT v.item_id,v.object_key,v.size,v.sha256,v.state FROM drive_version v
    JOIN drive_item i ON i.id=v.item_id WHERE v.id=? AND v.organization_id=? AND ${VISIBLE}`,
  )
    .bind(versionId, actor.orgId, actor.orgId, actor.userId)
    .first<{ item_id: string; object_key: string; size: number; sha256: string; state: string }>();
  if (!version) throw new HTTPException(404, { message: "Upload not found." });
  if (version.state === "pending") {
    if (bytes.length !== version.size || (await contentDigest(bytes)) !== version.sha256)
      throw new HTTPException(422, {
        message: "The file changed while uploading. Choose it again.",
      });
    await fileBucket(env).put(version.object_key, bytes, {
      httpMetadata: { contentType: "application/octet-stream" },
      customMetadata: workspaceObject(actor.orgId),
      sha256: version.sha256,
    });
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE drive_version SET state='ready' WHERE id=? AND organization_id=? AND state='pending'",
      ).bind(versionId, actor.orgId),
      env.DB.prepare(
        `UPDATE drive_item SET state='ready',current_version_id=?1,updated_at=?2 WHERE id=?3 AND organization_id=?4
        AND (current_version_id IS NULL OR (SELECT created_at FROM drive_version WHERE id=current_version_id)
          <= (SELECT created_at FROM drive_version WHERE id=?1))`,
      ).bind(versionId, now, version.item_id, actor.orgId),
      env.DB.prepare(
        `INSERT INTO object_purge(object_key,retired_at) SELECT object_key,?3 ${PRUNED} ${RETIRE_CONFLICT}`,
      ).bind(version.item_id, actor.orgId, now),
      env.DB.prepare(`DELETE FROM drive_version WHERE id IN (SELECT id ${PRUNED})`).bind(
        version.item_id,
        actor.orgId,
      ),
    ]);
  }
  return item(await find(env, actor, version.item_id));
}

/** Streams a live file's current version, or one kept version, checked
 * against its recorded digest as it is sent (Range and ETag, docs/drive.md). */
export async function streamDriveFile(
  env: AppBindings,
  actor: DriveActor,
  id: string,
  versionId: string | null,
  request: DownloadRequest,
) {
  const row = await liveFile(env, actor, id);
  const version = await env.DB.prepare(
    `SELECT v.object_key,v.size,v.sha256 FROM drive_version v JOIN drive_item i ON i.id=v.item_id
    WHERE i.id=?1 AND i.organization_id=?2 AND v.state='ready' AND v.id=coalesce(?3,i.current_version_id)`,
  )
    .bind(id, actor.orgId, versionId)
    .first<{ object_key: string; size: number; sha256: string }>();
  if (!version) throw notFound();
  return {
    name: row.name,
    body: await storedFileDownload(
      fileBucket(env),
      { objectKey: version.object_key, size: version.size, sha256: version.sha256 },
      request,
      "This file could not be read. Try again later.",
    ),
  };
}

/** Bytes of one ready version (the current one when `versionId` is null). */
async function versionBytes(
  env: AppBindings,
  actor: DriveActor,
  itemId: string,
  versionId: string | null,
) {
  const version = await env.DB.prepare(
    `SELECT v.object_key,v.size,v.sha256 FROM drive_version v JOIN drive_item i ON i.id=v.item_id
    WHERE i.id=?1 AND i.organization_id=?2 AND v.state='ready' AND v.id=coalesce(?3,i.current_version_id)`,
  )
    .bind(itemId, actor.orgId, versionId)
    .first<{ object_key: string; size: number; sha256: string }>();
  if (!version) throw notFound();
  const object = await fileBucket(env).get(version.object_key);
  const bytes = object ? new Uint8Array(await object.arrayBuffer()) : null;
  if (!bytes || bytes.length !== version.size || (await contentDigest(bytes)) !== version.sha256)
    throw new HTTPException(503, { message: "This file could not be read. Try again later." });
  return bytes;
}

/** A live ready file the caller can see, for version operations. */
async function liveFile(env: AppBindings, actor: DriveActor, id: string) {
  const row = await find(env, actor, id);
  if (row.kind !== "file" || row.state !== "ready" || (await ancestry(env, actor, id)).trashed)
    throw notFound();
  return row;
}

export async function listDriveVersions(env: AppBindings, actor: DriveActor, id: string) {
  await liveFile(env, actor, id);
  const rows = (
    await env.DB.prepare(
      `SELECT v.id,v.size,v.created_at,v.id=i.current_version_id AS current FROM drive_version v
      JOIN drive_item i ON i.id=v.item_id WHERE v.item_id=? AND v.organization_id=? AND v.state='ready'
      ORDER BY v.created_at DESC, v.id DESC LIMIT ?`,
    )
      .bind(id, actor.orgId, DRIVE_KEPT_VERSIONS + 1)
      .all<{ id: string; size: number; created_at: number; current: number }>()
  ).results;
  return {
    versions: rows.map((row) => ({
      id: row.id,
      size: row.size,
      current: row.current === 1,
      createdAt: iso(row.created_at),
    })),
  };
}

/** Reserves a new version of a live file; it becomes current once its bytes
 * are stored. The declared size counts against the quota from here. */
export async function createDriveVersion(
  env: AppBindings,
  actor: DriveActor,
  id: string,
  input: { requestId: string; size: number; sha256: string },
) {
  assertLiveService(env);
  const row = await liveFile(env, actor, id);
  const existing = await env.DB.prepare(
    "SELECT 1 FROM drive_version WHERE organization_id=? AND request_id=?",
  )
    .bind(actor.orgId, input.requestId)
    .first();
  if (!existing) {
    await assertStorageAvailable(env, actor.orgId, input.size);
    await reserving(
      versionInsert(env, actor, {
        id: crypto.randomUUID(),
        itemId: id,
        size: input.size,
        sha256: input.sha256,
        requestId: input.requestId,
        at: Date.now(),
      }).run(),
    );
  }
  return { item: item(row), uploadId: await reservedVersion(env, actor, id, input) };
}

/** Makes a kept version current again. Later uploads still become current. */
export async function restoreDriveVersion(
  env: AppBindings,
  actor: DriveActor,
  id: string,
  versionId: string,
) {
  assertLiveService(env);
  await liveFile(env, actor, id);
  const result = await env.DB.prepare(
    `UPDATE drive_item SET current_version_id=?1,updated_at=?2 WHERE id=?3 AND organization_id=?4
    AND EXISTS (SELECT 1 FROM drive_version WHERE id=?1 AND item_id=?3 AND organization_id=?4 AND state='ready')`,
  )
    .bind(versionId, Date.now(), id, actor.orgId)
    .run();
  if (!result.meta.changes) throw new HTTPException(404, { message: "Version not found." });
  return item(await find(env, actor, id));
}

export async function updateDriveItem(
  env: AppBindings,
  actor: DriveActor,
  id: string,
  change: { name?: string; parentId?: string | null },
) {
  assertLiveService(env);
  const row = await find(env, actor, id);
  if ((await ancestry(env, actor, id)).trashed) throw notFound();
  assertManages(actor, row);
  const parentId = change.parentId === undefined ? row.parent_id : change.parentId;
  if (change.parentId) {
    // Moves stay in the item's space and never place a folder inside itself.
    const chain = await liveFolder(env, actor, change.parentId, row.owner_user_id);
    if (chain.some((folder) => folder.id === id))
      throw new HTTPException(422, { message: "A folder cannot move into itself." });
  }
  await env.DB.prepare(
    "UPDATE drive_item SET name=?,parent_id=?,updated_at=? WHERE id=? AND organization_id=?",
  )
    .bind(change.name ?? row.name, parentId, Date.now(), id, actor.orgId)
    .run();
  return item(await find(env, actor, id));
}

export async function trashDriveItem(env: AppBindings, actor: DriveActor, id: string) {
  assertLiveService(env);
  const row = await find(env, actor, id);
  if ((await ancestry(env, actor, id)).trashed)
    throw new HTTPException(409, { message: "This item is already in Trash." });
  assertManages(actor, row);
  await env.DB.prepare(
    "UPDATE drive_item SET trashed_at=?,updated_at=? WHERE id=? AND organization_id=? AND trashed_at IS NULL",
  )
    .bind(Date.now(), Date.now(), id, actor.orgId)
    .run();
  return item(await find(env, actor, id));
}

/** Restores into the original folder, or the space root if that folder is
 * gone or in Trash itself. */
export async function restoreDriveItem(env: AppBindings, actor: DriveActor, id: string) {
  assertLiveService(env);
  const row = await find(env, actor, id);
  if (row.trashed_at === null)
    throw new HTTPException(409, { message: "This item is not in Trash." });
  assertManages(actor, row);
  let parentId = row.parent_id;
  if (parentId) {
    const { chain, trashed } = await ancestry(env, actor, parentId);
    if (trashed || chain.at(-1)?.id !== parentId) parentId = null;
  }
  await env.DB.prepare(
    "UPDATE drive_item SET trashed_at=NULL,parent_id=?,updated_at=? WHERE id=? AND organization_id=?",
  )
    .bind(parentId, Date.now(), id, actor.orgId)
    .run();
  return item(await find(env, actor, id));
}

/** Delete forever, from Trash only. Shared items need an owner or admin. */
export async function deleteDriveItem(env: AppBindings, actor: DriveActor, id: string) {
  assertLiveService(env);
  const row = await find(env, actor, id);
  if (row.trashed_at === null)
    throw new HTTPException(409, { message: "Move this item to Trash first." });
  if (row.owner_user_id === null && !actor.admin)
    throw new HTTPException(403, { message: "Only owners and admins can delete shared files." });
  const now = Date.now(),
    journal = erasureEntry("drive_deleted", { organizationId: actor.orgId, subjects: [id] }, now);
  const db = env.DB;
  await db.batch([
    journalStatement(
      db,
      journal,
      "EXISTS (SELECT 1 FROM drive_item WHERE id=? AND organization_id=? AND trashed_at IS NOT NULL)",
      [id, actor.orgId],
    ),
    ...driveDeletion(actor.orgId, id, now).map((step) => db.prepare(step.sql).bind(...step.params)),
  ]);
  await flushAfterCommit(env, [journal]);
  return { deleted: true as const };
}

/** Nightly retention: Trash older than 30 days and abandoned uploads, including
 * new versions of live files. Not
 * journalled; a restore re-runs it from the restored times. */
export async function sweepDrive(env: AppBindings, now = Date.now()) {
  assertLiveService(env);
  const due = (
    await env.DB.prepare(
      `SELECT id,organization_id FROM drive_item WHERE trashed_at<?
      UNION SELECT id,organization_id FROM drive_item WHERE state='pending' AND created_at<? LIMIT ?`,
    )
      .bind(now - TRASH_MS, now - PENDING_MS, SWEEP_LIMIT)
      .all<{ id: string; organization_id: string }>()
  ).results;
  for (const row of due)
    await env.DB.batch(
      driveDeletion(row.organization_id, row.id, now).map((step) =>
        env.DB.prepare(step.sql).bind(...step.params),
      ),
    );
  // An abandoned version's bytes may have been stored before its commit failed.
  const stale = "FROM drive_version WHERE state='pending' AND created_at<?2";
  const [, versions] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO object_purge(object_key,retired_at) SELECT object_key,?1 ${stale} ${RETIRE_CONFLICT}`,
    ).bind(now, now - PENDING_MS),
    env.DB.prepare(`DELETE ${stale.replace("?2", "?1")}`).bind(now - PENDING_MS),
  ]);
  return due.length + (versions?.meta.changes ?? 0);
}

/** Saves a ready attachment of a workspace message as a new Drive file. The
 * bytes are copied on the server and checked against the attachment's digest;
 * a retried request returns the same file. */
export async function saveAttachmentToDrive(
  env: AppBindings,
  actor: DriveActor,
  input: Omit<Placement, "name"> & { mailId: string; attachmentId: string },
) {
  const row = (await attachmentRows(env, actor.orgId, input.mailId)).find(
    (attachment) => attachment.id === input.attachmentId,
  );
  if (!row) throw new HTTPException(404, { message: "Attachment not found." });
  if (row.size > MAX_DRIVE_UPLOAD_BYTES)
    throw new HTTPException(413, { message: "Drive files can be at most 25 MiB for now." });
  const bytes = await attachmentBytes(env, row);
  const named = driveName.safeParse(row.filename);
  const created = await createDriveFile(env, actor, {
    space: input.space,
    parentId: input.parentId,
    requestId: input.requestId,
    name: withTypeExtension(named.success ? named.data : "attachment", row.type),
    type: row.type,
    size: bytes.length,
    sha256: await contentDigest(bytes),
  });
  return { item: await uploadDriveContent(env, actor, created.uploadId, bytes) };
}

/** Attaches the current version of a visible live file to an idle draft,
 * refusing an oversized file from its metadata before reading any bytes. */
export async function attachDriveFile(
  env: AppBindings,
  actor: DriveActor,
  id: string,
  input: { mailId: string; uploadId: string },
) {
  const row = await liveFile(env, actor, id);
  if ((row.size ?? 0) > MAX_ATTACHMENT_BYTES)
    throw new HTTPException(413, { message: EMAIL_ATTACHMENT_LIMIT });
  const bytes = await versionBytes(env, actor, id, null);
  const filename = attachmentFilename.safeParse(row.name),
    type = attachmentType.safeParse(row.type);
  return attachDraftFile(
    env,
    actor.orgId,
    input.mailId,
    {
      filename: filename.success ? filename.data : "attachment",
      type: type.success ? type.data : "application/octet-stream",
      bytes,
    },
    input.uploadId,
  );
}
