import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after } from "node:test";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { finishFixtureSetup } from "./fixture-setup.ts";
import { ownTestFixture } from "./fixture-owner.ts";
import { freshFixtureMigrationBatches } from "./migration-batches.ts";
import { D1_DISPATCH_WORKER, d1DispatchSecret, dispatchD1 } from "./d1-dispatch.ts";
import { objectClassOf } from "../../src/worker/db/data-classes.ts";
import { MAIL_SEARCH_TABLES } from "../../src/worker/db/schema/mail-search-policy.ts";
import { pollBeforeDispatch } from "../../scripts/service-backup/miniflare-transport.ts";

const MIGRATIONS = join(import.meta.dirname, "../../drizzle");

// A test process runs against frozen source. Reuse only parsed SQL strings;
// a new runtime/database executes every migration.
const files = readdirSync(MIGRATIONS)
  .filter((name) => name.endsWith(".sql"))
  .sort();
const migrations = files.map((file) =>
  readFileSync(join(MIGRATIONS, file), "utf8")
    .split("--> statement-breakpoint")
    .map((statement) => statement.trim())
    .filter(Boolean),
);
const migrationBatches = freshFixtureMigrationBatches(migrations);

// Objects that tests write directly to prove sweeps and backups keep or refuse
// unknown keys, and the backup seed's synthetic layout. Application code never
// writes these.
const FIXTURE_OBJECTS = [
  "lease/",
  "left/",
  "orphan/",
  "unreferenced/",
  "mail-files/",
  "mail-originals/",
  "mail-evidence/",
];
/** Every object a test writes must sit under a declared data-class prefix. */
function assertDeclaredObject(key: unknown) {
  if (
    typeof key !== "string" ||
    (!objectClassOf(key) && !FIXTURE_OBJECTS.some((prefix) => key.startsWith(prefix)))
  )
    throw new Error(`R2 key outside a declared data-class prefix: ${String(key).slice(0, 80)}`);
}

const SCHEMA = "SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name";
// The derived search index and its FTS5 shadow tables follow mail through
// triggers; deleting their rows directly would corrupt the index.
const TABLES = `SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT IN (${MAIL_SEARCH_TABLES.map((name) => `'${name}'`).join(",")}) ORDER BY name`;

interface Runtime {
  mf: Miniflare;
  secret: string;
  db: D1Database;
  bucket: R2Bucket;
  journal: R2Bucket;
}

// Runtimes released with the migrated schema intact, wiped empty (ADR 0108).
// One file process only reuses its own runtimes; files never share storage.
const idle: Runtime[] = [];
let pristine: string | undefined;
let closing = false;
after(async () => {
  closing = true;
  await Promise.all(idle.splice(0).map((runtime) => runtime.mf.dispose()));
});

async function schemaOf(db: D1Database) {
  return JSON.stringify((await db.prepare(SCHEMA).all()).results);
}

async function boot(): Promise<Runtime> {
  const secret = d1DispatchSecret();
  const mf = pollBeforeDispatch(
    new Miniflare(
      convertV4MiniflareOptions({
        modules: true,
        script: D1_DISPATCH_WORKER,
        bindings: { D1_DISPATCH_SECRET: secret },
        compatibilityDate: "2026-09-30",
        r2Buckets: { MAIL_FILES: "test-mail-files", ERASURE_JOURNAL: "test-erasure-journal" },
        d1Databases: { DB: "00000000-0000-4000-8000-00000000test" },
      }),
    ),
  );

  return finishFixtureSetup(mf, async () => {
    const db = dispatchD1(mf, secret);
    for (const statements of migrationBatches) {
      await db.batch(statements.map((statement) => db.prepare(statement)));
    }
    pristine ??= await schemaOf(db);
    const bucket = (await mf.getR2Bucket("MAIL_FILES")) as unknown as R2Bucket;
    const journal = (await mf.getR2Bucket("ERASURE_JOURNAL")) as unknown as R2Bucket;
    return { mf, secret, db, bucket, journal };
  });
}

/** Empties every application table and object. False when a test changed the
 * schema (dropped triggers, added tables): that runtime is never reused. */
async function reset({ db, bucket, journal }: Runtime) {
  if ((await schemaOf(db)) !== pristine) return false;
  const tables = (await db.prepare(TABLES).all<{ name: string }>()).results.map(
    ({ name }) => `"${name.replaceAll('"', '""')}"`,
  );
  await db.batch([
    db.prepare("PRAGMA defer_foreign_keys = true"),
    ...tables.map((table) => db.prepare(`DELETE FROM ${table}`)),
    db.prepare("INSERT INTO mail_search(mail_search) VALUES ('delete-all')"),
  ]);
  const rows = await db
    .prepare(`SELECT ${tables.map((table) => `EXISTS(SELECT 1 FROM ${table})`).join(" OR ")} AS r`)
    .first<{ r: number }>();
  if (rows?.r !== 0) return false;
  for (const store of [bucket, journal])
    for (;;) {
      const page = await store.list({ limit: 1000 });
      if (!page.objects.length) break;
      await store.delete(page.objects.map((object) => object.key));
    }
  return (await schemaOf(db)) === pristine;
}

/** Stops a test's handles at dispose, so late background work fails instead of
 * reaching the next test's storage. Release waits for calls already in flight. */
function lease(runtime: Runtime) {
  let revoked = false;
  let multipartUsed = false;
  const pending = new Set<PromiseLike<unknown>>();
  function guarded<T>(call: () => T): T {
    if (revoked) throw new Error("Test fixture used after dispose.");
    const value = call();
    const thenable = value as { then?: unknown } | null | undefined;
    if (thenable && typeof thenable.then === "function") {
      const promise = Promise.resolve(value as PromiseLike<unknown>);
      pending.add(promise);
      const settle = () => pending.delete(promise);
      promise.then(settle, settle);
    }
    return value;
  }
  // prepare() and bind() stay local; every execution is one guarded dispatch.
  const db = dispatchD1(
    { dispatchFetch: (...args) => guarded(() => runtime.mf.dispatchFetch(...args)) },
    runtime.secret,
  );
  const multipart = (upload: R2MultipartUpload) =>
    new Proxy(upload, {
      get(target, property) {
        const value = guarded(() => Reflect.get(target, property, target));
        return typeof value === "function"
          ? (...args: unknown[]) => guarded(() => Reflect.apply(value, target, args))
          : value;
      },
    });
  const bucket = new Proxy(runtime.bucket, {
    get(target, property) {
      const value = guarded(() => Reflect.get(target, property, target));
      if (typeof value !== "function") return value;
      if (property === "resumeMultipartUpload")
        return (...args: unknown[]) =>
          guarded(() => {
            multipartUsed = true;
            return multipart(Reflect.apply(value, target, args) as R2MultipartUpload);
          });
      if (property === "put")
        return (...args: unknown[]) =>
          guarded(() => {
            assertDeclaredObject(args[0]);
            return Reflect.apply(value, target, args);
          });
      if (property === "createMultipartUpload")
        return (...args: unknown[]) =>
          guarded(() => {
            assertDeclaredObject(args[0]);
            multipartUsed = true;
            return Promise.resolve(Reflect.apply(value, target, args)).then((upload) =>
              multipart(upload as R2MultipartUpload),
            );
          });
      return (...args: unknown[]) => guarded(() => Reflect.apply(value, target, args));
    },
  });
  // Journal entries are the only objects in the erasure bucket (ADR 0157).
  const journal = new Proxy(runtime.journal, {
    get(target, property) {
      const value = guarded(() => Reflect.get(target, property, target));
      if (typeof value !== "function") return value;
      return (...args: unknown[]) =>
        guarded(() => {
          if (
            property === "put" &&
            !/^v1\/\d{4}-\d{2}-\d{2}\/\d{13}-[\w-]+\.json$/.test(String(args[0]))
          )
            throw new Error("Erasure journal key outside v1/<day>/<ms>-<id>.json");
          return Reflect.apply(value, target, args);
        });
    },
  });
  async function release() {
    revoked = true;
    while (pending.size) await Promise.allSettled(pending);
    // R2 cannot enumerate unfinished uploads. A later lease must not be able
    // to resume an earlier upload ID, even through a newly created handle.
    const reusable = !multipartUsed && !closing && (await reset(runtime).catch(() => false));
    if (reusable && !closing) idle.push(runtime);
    else await runtime.mf.dispose();
  }
  return { db, bucket, journal, release };
}

/**
 * A real D1 (workerd SQLite) in memory with every drizzle/ migration applied
 * in order. Each call is an isolated, empty database; dispose it in `after()`.
 * Statements run through one dispatch each (ADR 0093). A disposed fixture's
 * runtime is wiped and reused by later fixtures in the same file (ADR 0108).
 */
export async function createTestD1() {
  const runtime = idle.pop() ?? (await boot());
  const handle = lease(runtime);
  const owner = ownTestFixture({ dispose: handle.release });
  return {
    db: handle.db,
    filesBucket: handle.bucket,
    journalBucket: handle.journal,
    dispose: owner.dispose,
  };
}
