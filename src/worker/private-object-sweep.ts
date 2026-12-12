import { assertLiveService } from "./recovery-mode.ts";
import { OWNED_PREFIXES, retireUnreferenced } from "./object-purge.ts";
import type { AppBindings } from "./env.ts";

/** Objects younger than this are never retired: owners are reserved before
 * bytes are written, and a slow or interrupted upload keeps its grace period. */
const GRACE_MS = 24 * 60 * 60 * 1000;
const PAGE = 50;

/** An import, source-journal or Drive object is retired only after its owner and
 * every stored key reference are gone, i.e. after mailbox, workspace or account
 * deletion cascaded its rows (`referencedSql`). The delayed purge deletes it
 * (ADR 0157). */
async function sweepPrefix(
  env: AppBindings,
  bucket: R2Bucket,
  spec: (typeof OWNED_PREFIXES)[number],
  now: number,
) {
  const db = env.DB,
    id = `prefix:${spec.cursor}`;
  const position = await db
    .prepare("SELECT cursor FROM attachment_sweep WHERE id=?")
    .bind(id)
    .first<{ cursor: string | null }>();
  const page = await bucket.list({
    prefix: spec.prefix,
    limit: PAGE,
    ...(position?.cursor ? { cursor: position.cursor } : {}),
  });
  const old = page.objects
    .filter((object) => object.uploaded.getTime() < now - GRACE_MS)
    .map((object) => object.key);
  const retired = await retireUnreferenced(db, old, now);
  const cursor = page.truncated ? page.cursor : null;
  await db
    .prepare(
      "INSERT INTO attachment_sweep(id,cursor) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET cursor=excluded.cursor",
    )
    .bind(id, cursor)
    .run();
  return retired;
}

/** Bounded nightly retirement of private import, source and Drive objects whose owners are gone. */
export async function sweepPrivateObjects(env: AppBindings, now = Date.now()) {
  assertLiveService(env);
  const bucket = env.MAIL_FILES;
  if (!bucket) return 0;
  let retired = 0;
  for (const spec of OWNED_PREFIXES) retired += await sweepPrefix(env, bucket, spec, now);
  return retired;
}
