/**
 * Off-account hosted backup operator (ADR 0157 tier 2, ADR 0167). Runs on the
 * owner's machine with read-only tokens; it never writes to Cloudflare.
 *
 *   npm run backup:hosted -- keygen        --out <file>
 *   npm run backup:hosted -- capture       --env production --out <new dir> --key-file <file>
 *   npm run backup:hosted -- restore-local --capture <dir> --key-file <file> --target <new dir>
 *   npm run backup:hosted -- pull-journal  --env production --out <dir>
 *   npm run backup:hosted -- status        --captures <dir> [--journal <dir>] [--env production]
 *
 * Environment (never arguments, never logged):
 *   CLOUDFLARE_ACCOUNT_ID                 account that owns the environment
 *   SENLO_BACKUP_D1_TOKEN                 API token with only "D1 Read"
 *   SENLO_BACKUP_R2_ACCESS_KEY_ID         R2 token "Object Read only", scoped to
 *   SENLO_BACKUP_R2_SECRET_ACCESS_KEY       senlo-attachments-<env> and senlo-erasure-journal-<env>
 *   MAIL_OBJECT_KEY                       the ring, for the required-asset audit
 *
 * `capture` reads the Time Travel bookmark, captures every D1 row and
 * MAIL_FILES object twice into the encrypted ADR 0035 archive, reads the
 * bookmark again and verifies the same database state throughout. Output holds
 * counts, bookmarks and identities only: no keys, IDs, names or content.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { loadTrustedCatalog, type TrustedCatalog } from "./catalog.ts";
import { coordinator } from "./coordinator.ts";
import { backupFailureDiagnostic } from "./diagnostic.ts";
import { canonicalJson, type BoundedReport } from "./format.ts";
import { LocalArchiveFiles } from "./fs.ts";
import {
  d1Bookmark,
  d1BookmarkObservation,
  RequestPacer,
  restD1,
  s3R2,
  type Fetch,
} from "./hosted-transport.ts";
import { createLocalBackupRuntime } from "./local.ts";
import { parseJournalEntry } from "../../src/worker/restore-replay.ts";

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
export const CAPTURE_FORMAT = "senlo-hosted-capture-v1";
/** ADR 0157: alert when the newest weekly archive is older than 8 days. */
export const MAX_ARCHIVE_AGE_DAYS = 8;
/** Time Travel keeps 30 days on Workers Paid; 29 days back must still resolve. */
export const TIME_TRAVEL_PROBE_DAYS = 29;
const PULL_MARKER = "last-pull.json";

function fail(message: string): never {
  throw new Error(message);
}
function newDirectory(path: string | undefined, name: string) {
  if (!path || !isAbsolute(path) || normalize(path) !== path)
    fail(`Give --${name} as an absolute, normalized path.`);
  if (existsSync(path)) fail(`--${name} must not exist yet.`);
  if (realpathSync(dirname(path)) !== dirname(path))
    fail(`The parent of --${name} must exist without symlinks.`);
  return path;
}
function readKey(path: string | undefined) {
  if (!path || !isAbsolute(path)) fail("Give --key-file as an absolute path.");
  const stats = lstatSync(path);
  if (!stats.isFile() || stats.isSymbolicLink() || (stats.mode & 0o077) !== 0)
    fail("The key file must be a regular file readable only by you (chmod 600).");
  const key = readFileSync(path);
  if (key.length !== 32) fail("The key file must hold exactly 32 bytes.");
  return key;
}
function required(name: string) {
  const value = process.env[name]?.trim();
  if (!value) fail(`Set ${name} (see docs/operations/hosted-backups.md#tokens).`);
  return value;
}

interface Product {
  name: string;
  environments: Record<string, { url?: string; d1DatabaseId?: string }>;
}
export function hostedEnvironment(product: Product, environment: string | undefined) {
  if (!environment || environment === "development" || !product.environments[environment])
    fail("Choose a hosted --env from product.json, for example production.");
  const settings = product.environments[environment]!;
  if (!settings.d1DatabaseId || !settings.url)
    fail(`Set environments.${environment}.d1DatabaseId and url in product.json.`);
  return {
    environment,
    databaseId: settings.d1DatabaseId,
    url: settings.url,
    attachments: `${product.name}-attachments-${environment}`,
    journal: `${product.name}-erasure-journal-${environment}`,
  };
}

/** Identity of the capturing checkout. The hosted bundle is not hashed: the
 * archive is bound to the commit whose schema and migrations it was read with. */
export function hostedCatalog(
  root: string,
  build: { commit: string; tree: string; environment: string },
): TrustedCatalog {
  return loadTrustedCatalog(root, {
    gitCommit: build.commit,
    gitTree: build.tree,
    workerBundleBytes: Buffer.from(canonicalJson({ kind: "hosted-capture-source", ...build })),
    nonsecretConfigBytes: Buffer.from(
      canonicalJson({
        kind: "hosted-capture",
        environment: build.environment,
        serviceMode: "recovery",
      }),
    ),
  });
}

export interface CaptureInput {
  root: string;
  build: { commit: string; tree: string; environment: string };
  directory: string;
  key: Uint8Array;
  accountId: string;
  databaseId: string;
  d1Token: string;
  r2: { endpoint: string; bucket: string; accessKeyId: string; secretAccessKey: string };
  objectKey?: string;
  fetch?: Fetch;
  pacer?: RequestPacer;
  now?: () => number;
  verifyRecovery?: () => Promise<void>;
  wait?: (milliseconds: number) => Promise<unknown>;
}
interface RecoveryRestorePoints {
  startTimestamp: string;
  endTimestamp: string;
  startBookmark: string;
  endBookmark: string;
}
export interface CaptureReport {
  format: typeof CAPTURE_FORMAT;
  environment: string;
  commit: string;
  tree: string;
  startedAt: string;
  completedAt: string;
  durationMilliseconds: number;
  startBookmark: string;
  endBookmark: string;
  recoveryRestorePoints?: RecoveryRestorePoints;
  consistent: boolean;
  d1Requests: number;
  capture: BoundedReport;
  preflight?: BoundedReport;
}

async function recoveryRestorePoints(
  rest: Parameters<typeof d1Bookmark>[0],
  startTime: number,
  endTime: number,
  wait: (milliseconds: number) => Promise<unknown>,
): Promise<RecoveryRestorePoints> {
  // D1 documents minute-resolution recovery. Take the previous minute at
  // the start and the next minute at the end, using the provider's clock.
  const minute = 60_000;
  const start = (Math.floor(startTime / minute) - 1) * minute;
  const end = (Math.floor(endTime / minute) + 1) * minute;
  const startTimestamp = new Date(start).toISOString();
  const endTimestamp = new Date(end).toISOString();
  await wait(end - endTime + 1_000);
  const [startPoint, endPoint] = await Promise.all([
    d1BookmarkObservation({ ...rest, timestamp: startTimestamp }),
    d1BookmarkObservation({ ...rest, timestamp: endTimestamp }),
  ]);
  if (
    startPoint.time === undefined ||
    endPoint.time === undefined ||
    startPoint.time < end ||
    endPoint.time < end
  )
    fail("hosted_restore_point_clock_unverified");
  return {
    startTimestamp,
    endTimestamp,
    startBookmark: startPoint.bookmark,
    endBookmark: endPoint.bookmark,
  };
}

/** Captures, then keeps the archive only when D1 did not change meanwhile. */
export async function captureHosted(input: CaptureInput): Promise<CaptureReport> {
  const now = input.now ?? Date.now;
  const started = now();
  const pacer = input.pacer ?? new RequestPacer();
  const rest = {
    accountId: input.accountId,
    databaseId: input.databaseId,
    token: input.d1Token,
    fetch: input.fetch,
    pacer,
  };
  mkdirSync(input.directory, { mode: 0o700 });
  const start = await d1BookmarkObservation(rest);
  const catalog = hostedCatalog(input.root, input.build);
  const { db } = restD1(rest);
  const { bucket } = s3R2({
    endpoint: input.r2.endpoint,
    bucket: input.r2.bucket,
    credentials: { accessKeyId: input.r2.accessKeyId, secretAccessKey: input.r2.secretAccessKey },
    fetch: input.fetch,
  });
  const runtime = await createLocalBackupRuntime({
    repositoryRoot: input.root,
    identity: catalog.identity,
    profile: "cf-managed",
    objectKey: input.objectKey,
    hosted: {
      db,
      bucket,
      attestation: {
        kind: "hosted-read-only-bookmark",
        sourceId: "",
        environment: input.build.environment,
        startBookmark: start.bookmark,
        localOnly: false,
        serviceMode: "recovery",
        readOnlyTransport: true,
      },
    },
  });
  const archive = new LocalArchiveFiles(join(input.directory, "archive"));
  try {
    let capture: BoundedReport;
    try {
      await runtime.initialize(catalog);
      capture = await coordinator.capture({
        source: runtime.source,
        archive,
        catalog,
        key: input.key,
        frozenSource: runtime.sourceAttestation,
      });
    } finally {
      await runtime.dispose();
    }
    const end = await d1BookmarkObservation(rest);
    let restorePoints: RecoveryRestorePoints | undefined;
    if (
      capture.complete &&
      start.bookmark !== end.bookmark &&
      input.verifyRecovery &&
      start.time !== undefined &&
      end.time !== undefined &&
      end.time >= start.time
    ) {
      await input.verifyRecovery();
      restorePoints = await recoveryRestorePoints(rest, start.time, end.time, input.wait ?? sleep);
    }
    await input.verifyRecovery?.();
    const matchingBookmarks =
      start.bookmark === end.bookmark ||
      (restorePoints !== undefined && restorePoints.startBookmark === restorePoints.endBookmark);
    const preflight =
      capture.complete && matchingBookmarks
        ? (await coordinator.preflight({ archive, catalog, key: input.key })).report
        : undefined;
    const completed = now();
    const report: CaptureReport = {
      format: CAPTURE_FORMAT,
      environment: input.build.environment,
      commit: input.build.commit,
      tree: input.build.tree,
      startedAt: new Date(started).toISOString(),
      completedAt: new Date(completed).toISOString(),
      durationMilliseconds: completed - started,
      startBookmark: start.bookmark,
      endBookmark: end.bookmark,
      ...(restorePoints ? { recoveryRestorePoints: restorePoints } : {}),
      consistent: Boolean(preflight?.complete),
      d1Requests: pacer.requests,
      capture,
      ...(preflight ? { preflight } : {}),
    };
    if (!report.consistent) rmSync(archive.directory, { recursive: true, force: true });
    writeFileSync(join(input.directory, "capture.json"), `${canonicalJson(report)}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    return report;
  } catch (error) {
    rmSync(archive.directory, { recursive: true, force: true });
    throw error;
  }
}

/** Restores a capture into a brand-new local, quarantined D1/R2 target. */
export async function restoreLocal(input: {
  root: string;
  capture: string;
  key: Uint8Array;
  target: string;
  objectKey?: string;
}) {
  const report = JSON.parse(
    readFileSync(join(input.capture, "capture.json"), "utf8"),
  ) as CaptureReport;
  if (report.format !== CAPTURE_FORMAT || !report.consistent)
    fail("This capture is incomplete or inconsistent; it cannot be restored.");
  const catalog = hostedCatalog(input.root, {
    commit: report.commit,
    tree: report.tree,
    environment: report.environment,
  });
  const archive = new LocalArchiveFiles(join(input.capture, "archive"));
  const runtime = await createLocalBackupRuntime({
    repositoryRoot: input.root,
    identity: catalog.identity,
    profile: "cf-managed",
    persistDirectory: input.target,
    objectKey: input.objectKey,
  });
  try {
    const restore = await coordinator.restoreFresh({
      archive,
      catalog,
      key: input.key,
      target: runtime.target,
      recoveryTarget: runtime.targetAttestation,
    });
    return { restore, state: runtime.status().state, targetId: runtime.targetAttestation.targetId };
  } finally {
    await runtime.dispose();
  }
}

/** Copies journal entries newer than the newest local one (daily pull). */
export async function pullJournal(input: {
  directory: string;
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  fetch?: Fetch;
}) {
  const local = existsSync(join(input.directory, "v1"))
    ? (readdirSync(join(input.directory, "v1"), { recursive: true }) as string[])
        .filter((path) => path.endsWith(".json"))
        .map((path) => `v1/${path.split("\\").join("/")}`)
        .sort()
    : [];
  const { bucket } = s3R2({
    endpoint: input.endpoint,
    bucket: input.bucket,
    credentials: { accessKeyId: input.accessKeyId, secretAccessKey: input.secretAccessKey },
    fetch: input.fetch,
  });
  let cursor: string | undefined;
  let copied = 0;
  const startAfter = local.at(-1);
  do {
    const page = await bucket.list({
      limit: 1000,
      cursor,
      ...(startAfter && !cursor ? { startAfter } : {}),
    } as R2ListOptions);
    for (const object of page.objects) {
      if (!/^v1\/\d{4}-\d{2}-\d{2}\/\d+-[0-9a-f-]+\.json$/.test(object.key))
        fail("The journal bucket holds an unexpected object; nothing more was copied.");
      const body = await bucket.get(object.key);
      if (!body || !("arrayBuffer" in body)) fail("A journal entry vanished while copying.");
      const text = Buffer.from(await body.arrayBuffer()).toString("utf8");
      parseJournalEntry(object.key, text);
      const path = join(input.directory, ...object.key.split("/"));
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      if (existsSync(path)) {
        if (readFileSync(path, "utf8") !== text)
          fail("A pulled journal file differs from the bucket.");
        continue;
      }
      writeFileSync(path, text, { flag: "wx", mode: 0o600 });
      copied++;
    }
    cursor = page.truncated ? (page as { cursor?: string }).cursor : undefined;
  } while (cursor);
  const result = { copied, total: local.length + copied, pulledAt: new Date().toISOString() };
  // A quiet day copies nothing; the marker still proves the pull ran.
  writeFileSync(join(input.directory, PULL_MARKER), `${canonicalJson(result)}\n`, { mode: 0o600 });
  return result;
}

/** Freshness of the off-account copies; non-zero exit means "act now". */
export function captureStatus(
  directory: string,
  now = Date.now(),
  maxAgeDays = MAX_ARCHIVE_AGE_DAYS,
) {
  const captures = existsSync(directory)
    ? readdirSync(directory)
        .map((name) => join(directory, name, "capture.json"))
        .filter((path) => existsSync(path))
        .map((path) => JSON.parse(readFileSync(path, "utf8")) as CaptureReport)
        .filter((report) => report.format === CAPTURE_FORMAT && report.consistent)
        .sort((a, b) => a.completedAt.localeCompare(b.completedAt))
    : [];
  const newest = captures.at(-1);
  const ageDays = newest ? (now - Date.parse(newest.completedAt)) / 86_400_000 : null;
  return {
    archives: captures.length,
    newestCompletedAt: newest?.completedAt ?? null,
    newestAgeDays: ageDays === null ? null : Math.round(ageDays * 10) / 10,
    fresh: ageDays !== null && ageDays <= maxAgeDays,
  };
}
export function journalStatus(directory: string, now = Date.now()) {
  const marker = join(directory, PULL_MARKER);
  if (!existsSync(marker)) return { entries: 0, newestPullAgeHours: null };
  const pull = JSON.parse(readFileSync(marker, "utf8")) as { total: number; pulledAt: string };
  return {
    entries: pull.total,
    newestPullAgeHours: Math.round((now - Date.parse(pull.pulledAt)) / 360_000) / 10,
  };
}

function git(...args: string[]) {
  return execFileSync("git", args, { cwd: repositoryRoot, encoding: "utf8" }).trim();
}
/** The checkout must match the deployed commit; only product.json may differ
 * (it carries the recovery-mode switch for the capture window). */
function build(environment: string) {
  if (git("status", "--porcelain", "--", ".", ":(exclude)product.json"))
    fail("Capture from a clean checkout of the deployed commit (only product.json may differ).");
  return { commit: git("rev-parse", "HEAD"), tree: git("rev-parse", "HEAD^{tree}"), environment };
}
async function serviceModeOf(url: string, fetcher: Fetch = (i, init) => fetch(i, init)) {
  const response = await fetcher(new URL("/healthz", url).toString(), { method: "GET" });
  const body = (await response.json().catch(() => ({}))) as { serviceMode?: unknown };
  return typeof body.serviceMode === "string" ? body.serviceMode : "unreachable";
}

async function main(argv: string[]) {
  const [command, ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    options: {
      env: { type: "string" },
      out: { type: "string" },
      "key-file": { type: "string" },
      capture: { type: "string" },
      target: { type: "string" },
      captures: { type: "string" },
      journal: { type: "string" },
      "max-age-days": { type: "string" },
      "allow-live": { type: "boolean", default: false },
    },
  });
  const product = JSON.parse(readFileSync(join(repositoryRoot, "product.json"), "utf8")) as Product;
  const r2Endpoint = () => `https://${required("CLOUDFLARE_ACCOUNT_ID")}.r2.cloudflarestorage.com`;
  if (command === "keygen") {
    const path = values.out;
    if (!path || !isAbsolute(path)) fail("Give --out as an absolute path.");
    writeFileSync(path, randomBytes(32), { flag: "wx", mode: 0o600 });
    process.stdout.write("Wrote a new 32-byte archive key. Copy it to both offline places now.\n");
    return;
  }
  if (command === "capture") {
    const env = hostedEnvironment(product, values.env);
    const directory = newDirectory(values.out, "out");
    const key = readKey(values["key-file"]);
    const mode = await serviceModeOf(env.url);
    // Live capture is for rehearsal on an idle service; the bookmark still decides.
    if (mode !== "recovery" && !(values["allow-live"] && mode === "live"))
      fail(`${env.url} reports serviceMode ${mode}; deploy recovery mode first (runbook).`);
    const report = await captureHosted({
      root: repositoryRoot,
      build: build(env.environment),
      directory,
      key,
      accountId: required("CLOUDFLARE_ACCOUNT_ID"),
      databaseId: env.databaseId,
      d1Token: required("SENLO_BACKUP_D1_TOKEN"),
      r2: {
        endpoint: r2Endpoint(),
        bucket: env.attachments,
        accessKeyId: required("SENLO_BACKUP_R2_ACCESS_KEY_ID"),
        secretAccessKey: required("SENLO_BACKUP_R2_SECRET_ACCESS_KEY"),
      },
      objectKey: process.env.MAIL_OBJECT_KEY,
      ...(mode === "recovery"
        ? {
            verifyRecovery: async () => {
              if ((await serviceModeOf(env.url)) !== "recovery")
                fail("The hosted service left recovery mode during capture.");
            },
          }
        : {}),
    }).finally(() => key.fill(0));
    process.stdout.write(`${JSON.stringify({ ...report, serviceMode: mode })}\n`);
    if (!report.consistent) {
      process.stderr.write(
        "Capture discarded: D1 changed during the capture or preflight failed. Check that nothing writes, then run it again.\n",
      );
      process.exitCode = 1;
    }
    return;
  }
  if (command === "restore-local") {
    if (!values.capture || !isAbsolute(values.capture)) fail("Give --capture <capture dir>.");
    const target = newDirectory(values.target, "target");
    const key = readKey(values["key-file"]);
    const result = await restoreLocal({
      root: repositoryRoot,
      capture: values.capture,
      key,
      target,
      objectKey: process.env.MAIL_OBJECT_KEY,
    }).finally(() => key.fill(0));
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (!result.restore.complete || result.state !== "verified") {
      process.stderr.write(
        "Restore did not verify. The target stays quarantined; do not use it.\n",
      );
      process.exitCode = 1;
    }
    return;
  }
  if (command === "pull-journal") {
    const env = hostedEnvironment(product, values.env);
    if (!values.out || !isAbsolute(values.out)) fail("Give --out <journal dir>.");
    mkdirSync(values.out, { recursive: true, mode: 0o700 });
    const result = await pullJournal({
      directory: values.out,
      endpoint: r2Endpoint(),
      bucket: env.journal,
      accessKeyId: required("SENLO_BACKUP_R2_ACCESS_KEY_ID"),
      secretAccessKey: required("SENLO_BACKUP_R2_SECRET_ACCESS_KEY"),
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  if (command === "status") {
    if (!values.captures || !isAbsolute(values.captures))
      fail("Give --captures <dir of captures>.");
    const maxAge = values["max-age-days"] ? Number(values["max-age-days"]) : MAX_ARCHIVE_AGE_DAYS;
    const archives = captureStatus(values.captures, Date.now(), maxAge);
    const journal = values.journal ? journalStatus(values.journal) : undefined;
    let timeTravel: { probeDays: number; resolves: boolean } | undefined;
    if (values.env) {
      const env = hostedEnvironment(product, values.env);
      const timestamp = new Date(Date.now() - TIME_TRAVEL_PROBE_DAYS * 86_400_000).toISOString();
      const resolves = await d1Bookmark({
        accountId: required("CLOUDFLARE_ACCOUNT_ID"),
        databaseId: env.databaseId,
        token: required("SENLO_BACKUP_D1_TOKEN"),
        timestamp,
      }).then(
        () => true,
        () => false,
      );
      timeTravel = { probeDays: TIME_TRAVEL_PROBE_DAYS, resolves };
    }
    const problems = [
      ...(archives.fresh ? [] : [`newest archive older than ${maxAge} days or missing`]),
      ...(journal && (journal.newestPullAgeHours === null || journal.newestPullAgeHours > 26)
        ? ["journal not pulled in the last 26 hours"]
        : []),
      ...(timeTravel && !timeTravel.resolves ? ["Time Travel cannot resolve 29 days back"] : []),
    ];
    process.stdout.write(`${JSON.stringify({ archives, journal, timeTravel, problems })}\n`);
    if (problems.length) process.exitCode = 1;
    return;
  }
  fail(
    "Use keygen, capture, restore-local, pull-journal or status (docs/operations/hosted-backups.md).",
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main(process.argv.slice(2)).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    // Our own messages are operator guidance; transport codes are bounded.
    process.stderr.write(`${message}\n${JSON.stringify(backupFailureDiagnostic(error))}\n`);
    process.exit(1);
  });
