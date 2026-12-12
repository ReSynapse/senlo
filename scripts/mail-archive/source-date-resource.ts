/** Additive source planner resource child; no API, Worker or provider is initialized. */
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, readdir, readFile, lstat } from "node:fs/promises";
import { statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { getHeapStatistics } from "node:v8";
import { createHash } from "node:crypto";
import { indexArchiveSelection } from "../../src/core/archive-selection.ts";
import { planSourceArchive } from "../../src/core/mail-source-plan.ts";
import type { ArchiveStore } from "../../src/core/archive-store.ts";
import { archiveSha256, ARCHIVE_CHUNK_BYTES } from "../../src/core/archive-hash.ts";
import { encodeArchiveMetadata } from "../../src/core/archive-metadata.ts";
import { sourceImportRoot } from "../../src/core/contracts/mail-source-import.ts";
import { createSqliteArchiveStore } from "./sqlite-store.ts";
import { RESOURCE_POLICY } from "../service-backup/format.ts";
import { assertHistoricalRuntimeDependencies } from "./historical-dependencies.ts";
import {
  createSourceDateResourceFixture,
  sourceDateFixtureIdentity,
  SOURCE_DATE_RESOURCE_FIXTURE,
  type SourceDateResourceFixture,
} from "../../test/support/source-date-resource-fixture.ts";

declare const SOURCE_DATE_RESOURCE_REPOSITORY_ROOT: string;
const root =
  typeof SOURCE_DATE_RESOURCE_REPOSITORY_ROOT === "string"
    ? SOURCE_DATE_RESOURCE_REPOSITORY_ROOT
    : fileURLToPath(new URL("../..", import.meta.url));
const started = performance.now(),
  [fixtureName, mode] = process.argv.slice(2);
assert.ok(
  process.argv.length === 4 &&
    ["wide", "large-mbox"].includes(fixtureName!) &&
    ["fresh", "legacy"].includes(mode!),
);
assert.equal(process.env.TZ, SOURCE_DATE_RESOURCE_FIXTURE.timezone);
assert.equal(typeof globalThis.gc, "function", "Use the unchanged supported resource flags.");
const originalFetch = globalThis.fetch;
let apiCalls = 0;
globalThis.fetch = async () => {
  apiCalls++;
  throw new Error("Unexpected fetch during source resource operation.");
};
const parent = process.env.SENLO_SOURCE_RESOURCE_PARENT;
assert.ok(parent && parent.length < 4096, "An exact private parent-owned root is required.");
assert.equal(await realpath(parent), parent);
assert.equal(dirname(parent), await realpath(tmpdir()));
assert.ok(basename(parent).startsWith("senlo-source-resource-parent-"));
const parentStat = await lstat(parent);
assert.ok(parentStat.isDirectory() && !parentStat.isSymbolicLink());
assert.equal(parentStat.mode & 0o777, 0o700);
const directory = await realpath(await mkdtemp(join(parent, "operation-")));
const reads = { calls: 0, totalBytes: 0, maxReadBytes: 0, fixtureResidentBytes: 0 };
const live = { selection: 0, evidence: 0 },
  created = { selection: 0, evidence: 0 };
const maximum = { selection: 0, evidence: 0, combined: 0 };
const events: {
  event: string;
  kind: string;
  ordinal: number;
  selection: number;
  evidence: number;
}[] = [];
const paths = new Set<string>();
let peakDiskBytes = 0,
  peakLogicalDiskBytes = 0,
  largestStoreValue = 0;
function disk() {
  let allocated = 0,
    logical = 0;
  for (const path of paths)
    for (const file of ["index.sqlite", "index.sqlite-wal", "index.sqlite-shm"]) {
      try {
        const s = statSync(join(path, file));
        allocated += s.blocks * 512;
        logical += s.size;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  peakDiskBytes = Math.max(peakDiskBytes, allocated);
  peakLogicalDiskBytes = Math.max(peakLogicalDiskBytes, logical);
}
function factory(kind: "selection" | "evidence") {
  return async (signal?: AbortSignal): Promise<ArchiveStore> => {
    // This assertion is the externally observable strict-disposal barrier.
    assert.equal(live[kind], 0, `Simultaneous ${kind} stores`);
    const ordinal = ++created[kind],
      path = join(directory, `${kind}-${ordinal}`);
    const store = await createSqliteArchiveStore(path, signal);
    paths.add(path);
    live[kind]++;
    maximum[kind] = Math.max(maximum[kind], live[kind]);
    maximum.combined = Math.max(maximum.combined, live.selection + live.evidence);
    events.push({ event: "created", kind, ordinal, ...live });
    disk();
    let closing: Promise<void> | undefined;
    return {
      ...store,
      async insert(key, bytes) {
        largestStoreValue = Math.max(largestStoreValue, bytes.length);
        const result = await store.insert(key, bytes);
        disk();
        return result;
      },
      dispose() {
        if (!closing)
          closing = (async () => {
            events.push({ event: "dispose-start", kind, ordinal, ...live });
            disk();
            await store.dispose();
            // Count closed only after the actual database and owned directory disappear.
            await assert.rejects(readdir(path), { code: "ENOENT" });
            paths.delete(path);
            live[kind]--;
            events.push({ event: "dispose-complete", kind, ordinal, ...live });
            disk();
          })();
        return closing;
      },
    };
  };
}
let selection: Awaited<ReturnType<typeof indexArchiveSelection>> | undefined,
  plan: Awaited<ReturnType<typeof planSourceArchive>> | undefined;
let failure: unknown, result: Record<string, unknown> | undefined;
try {
  const fixture = createSourceDateResourceFixture(fixtureName as SourceDateResourceFixture, reads);
  const artifact = JSON.parse(
    await readFile(join(root, "test/fixtures/source-date-historical-roots.json"), "utf8"),
  );
  assert.equal(
    artifact.status,
    "captured-from-frozen-planner",
    "Generate the genuine historical roots before running this harness.",
  );
  assert.equal(artifact.oldCommit, "b8bb087856d0735d32d3643f59a9091ef5c18d91");
  assert.equal(artifact.oldPlannerBlob, "d9b4717e396dbd73fff50eba621a495bed0b98ca");
  assert.equal(artifact.oldDateBlob, "d796de35ab9485a3cc6ddd2e08c0b4d689a3b1ae");
  assert.equal(artifact.timezone, SOURCE_DATE_RESOURCE_FIXTURE.timezone);
  const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
  assert.equal(
    artifact.fixtureModuleSha256,
    digest(await readFile(join(root, "test/support/source-date-resource-fixture.ts"))),
  );
  assertHistoricalRuntimeDependencies(
    await readFile(join(root, "test/fixtures/source-date-historical-package-lock.json.gz")),
    await readFile(join(root, "package-lock.json")),
    artifact.dependencyLockSha256,
  );
  assert.equal(artifact.fixtureIdentity, sourceDateFixtureIdentity());
  const expected = sourceImportRoot.parse(artifact.roots[fixtureName!].root);
  const hash = (value: typeof expected) => archiveSha256(encodeArchiveMetadata(value, 16384));
  assert.equal(hash(expected), artifact.roots[fixtureName!].rootSha256);
  selection = await indexArchiveSelection(fixture.files, { store: factory("selection") });
  plan = await planSourceArchive(selection, {
    source: fixture.source,
    mboxDialect: "mboxrd",
    store: factory("evidence"),
    ...(mode === "legacy" ? { expectedRoot: expected } : {}),
  });
  const summary = plan.summary;
  assert.equal(summary.sourceFileCount, fixture.expected.files);
  assert.equal(summary.totalCount, fixture.expected.messages);
  assert.equal(summary.readyCount, fixture.expected.ready);
  assert.equal(summary.rejectedCount, fixture.expected.rejected);
  assert.equal(summary.unrecognizedCount, fixture.expected.unknown);
  assert.equal(created.evidence, mode === "legacy" ? 2 : 1);
  assert.equal(live.evidence, 1);
  assert.equal(summary.sourceFilesSha256, expected.sourceFilesSha256);
  if (mode === "legacy") assert.equal(hash(summary), hash(expected));
  else
    assert.notEqual(
      hash(summary),
      hash(expected),
      "Fixture must genuinely distinguish strict date policy from frozen old planner.",
    );
  let count = 0,
    after: string | undefined,
    acceptedLarge = false;
  do {
    const page = await plan.page(after, 50);
    assert.ok(page.entries.length <= 50);
    for (const preview of page.entries) {
      const item = await plan.entry(preview.ordinal);
      count++;
      assert.equal(
        item.receivedAt,
        mode === "fresh" ? "2024-02-01T00:00:00.000Z" : "2024-01-01T18:30:00.000Z",
      );
      if (fixture.expected.canonicalLargeMimeBytes !== null) {
        assert.equal(item.issue, null);
        assert.ok(item.normalized);
        assert.equal(item.mime?.size, fixture.expected.canonicalLargeMimeBytes);
        assert.equal((await plan.normalizedMetadata(item.ordinal)).contentTruncated, true);
        acceptedLarge = true;
      }
    }
    after = page.nextCursor ?? undefined;
  } while (after);
  assert.equal(count, fixture.expected.messages);
  if (fixtureName === "large-mbox") assert.equal(acceptedLarge, true);
  disk();
  result = {
    synthetic: true,
    hosted: false,
    activation: false,
    case: fixtureName,
    mode,
    fixtureIdentity: sourceDateFixtureIdentity(),
    expected: fixture.expected,
    originalRootSha256: hash(summary),
    historicalRootSha256: hash(expected),
    strictMismatchThenExactLegacyMatch: mode === "legacy",
    reads,
    storesCreated: created,
    maximumLiveStores: maximum,
    storeEvents: events,
    largestStoreValueBytes: largestStoreValue,
    boundaryPeakDiskAllocatedBytes: peakDiskBytes,
    boundaryPeakDiskLogicalBytes: peakLogicalDiskBytes,
    diskMeasurement:
      "All committed ArchiveStore insert/create/dispose boundaries; transient SQLite write-ahead log peaks between boundaries are not claimed.",
  };
} catch (error) {
  failure = error;
} finally {
  try {
    await plan?.dispose();
    await selection?.dispose();
    const remaining = await readdir(directory);
    assert.deepEqual(remaining, []);
    assert.deepEqual(live, { selection: 0, evidence: 0 });
    await rm(directory, { recursive: true, force: true });
  } finally {
    globalThis.fetch = originalFetch;
  }
}
const usage = process.resourceUsage(),
  peakRssBytes = usage.maxRSS * 1024;
const measurement = {
  apiCalls,
  peakRssBytes,
  targetPeakRssBytes: RESOURCE_POLICY.targetPeakRssBytes,
  resourceTargetMet: peakRssBytes <= RESOURCE_POLICY.targetPeakRssBytes,
  durationMilliseconds: Math.round(performance.now() - started),
  cpuMilliseconds: Math.round((usage.userCPUTime + usage.systemCPUTime) / 1000),
  cleanupComplete: true,
  measurement:
    "Complete operation child, including fixture creation, source indexing, strict plan, any legacy retry, full result paging and cleanup; compiler is a separate completed process.",
  runtime: {
    nodeVersion: process.versions.node,
    heapLimitBytes: getHeapStatistics().heap_size_limit,
    garbageCollectionAvailable: typeof globalThis.gc === "function",
    adaptiveOptimization: !process.execArgv.includes("--no-opt"),
    optimizeForSize: process.execArgv.includes("--optimize-for-size"),
  },
};
if (failure) {
  process.stderr.write(
    JSON.stringify({
      error: failure instanceof Error ? failure.message : "source_resource_failure",
      ...measurement,
      reads,
      created,
      maximum,
      events,
    }) + "\n",
  );
  process.exitCode = 1;
} else {
  assert.ok(reads.maxReadBytes <= ARCHIVE_CHUNK_BYTES);
  process.stdout.write(JSON.stringify({ ...result, ...measurement }) + "\n");
  if (!measurement.resourceTargetMet) process.exitCode = 1;
}
