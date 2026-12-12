/** Synthetic resource acceptance: actual D1/R2, all tables and a fresh target.
 * The complete operation runs in this measured process. No application Worker. */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getHeapStatistics } from "node:v8";
import { loadTrustedCatalog } from "./catalog.ts";
import { coordinator } from "./coordinator.ts";
import { LocalArchiveFiles } from "./fs.ts";
import { createLocalBackupRuntime, type LocalBackupRuntime } from "./local.ts";
import {
  dataFile,
  LIMITS,
  RESOURCE_POLICY,
  type BoundedReport,
  type RestoreTargetPort,
} from "./format.ts";
import { backupFailureDiagnostic } from "./diagnostic.ts";
import { releaseTransientMemory as collect } from "./resource.ts";
import { seedWholeServiceBackupFixture } from "../../test/support/service-backup-seed.ts";

declare const SENLO_BACKUP_REPOSITORY_ROOT: string;
const root =
  typeof SENLO_BACKUP_REPOSITORY_ROOT === "string"
    ? SENLO_BACKUP_REPOSITORY_ROOT
    : fileURLToPath(new URL("../..", import.meta.url));
const caseName = process.argv[2] ?? "fixture";
const started = performance.now();
let stage = "arguments";
let lastReport: BoundedReport | undefined;
const phases: { phase: string; peakRssBytes: number }[] = [];
function markPhase(next: string) {
  phases.push({ phase: stage, peakRssBytes: process.resourceUsage().maxRSS * 1024 });
  stage = next;
}
async function main() {
  assert.ok(process.argv.length <= 3 && ["fixture", "17m", "boundary"].includes(caseName));
  assert.equal(typeof globalThis.gc, "function", "Use the supported resource runtime.");
  const objectBytes =
    caseName === "fixture" ? 0 : caseName === "17m" ? 17 * 1024 ** 2 + 37 : LIMITS.objectBytes;
  // Keep the complete SQLite row below D1's documented 2,000,000-byte ceiling.
  const rowBytes = caseName === "boundary" ? 1_999_000 : 0;
  const catalog = loadTrustedCatalog(root, {
    gitCommit: "a".repeat(40),
    gitTree: "b".repeat(40),
    workerBundleBytes: Buffer.from("synthetic-resource-case"),
    nonsecretConfigBytes: Buffer.from('{"synthetic":true,"serviceMode":"recovery"}'),
  });
  const directory = await realpath(await mkdtemp(join(tmpdir(), "senlo-backup-resources-")));
  const archive = new LocalArchiveFiles(join(directory, "archive")),
    key = randomBytes(32);
  let source: LocalBackupRuntime | undefined, target: LocalBackupRuntime | undefined;
  try {
    markPhase("source");
    await collect();
    source = await createLocalBackupRuntime({ repositoryRoot: root, identity: catalog.identity });
    await source.initialize(catalog);
    await collect();
    await source.mutateOffline(seedWholeServiceBackupFixture);
    markPhase("seed");
    let expectedObjectHash = "";
    if (rowBytes)
      await source.mutateOffline(async (db) => {
        await db
          .prepare('UPDATE "user" SET name=CAST(zeroblob(?) AS TEXT) WHERE id=?')
          .bind(rowBytes, "fixture-alpha-user")
          .run();
      });
    if (objectBytes)
      await source.mutateOffline(async (_db, bucket) => {
        const upload = await bucket.createMultipartUpload("opaque/../resource-λ.bin", {
            httpMetadata: { contentType: "application/octet-stream", cacheControl: "private" },
            customMetadata: { synthetic: "resource-case" },
          }),
          parts: R2UploadedPart[] = [],
          hash = createHash("sha256");
        try {
          for (let offset = 0; offset < objectBytes; offset += 5 * 1024 ** 2) {
            let bytes: Buffer | undefined = Buffer.alloc(
              Math.min(5 * 1024 ** 2, objectBytes - offset),
            );
            for (let index = 0; index < bytes.length; index++)
              bytes[index] = (offset + index) % 251;
            hash.update(bytes);
            parts.push(await upload.uploadPart(parts.length + 1, bytes));
            bytes = undefined;
            await collect();
          }
          await upload.complete(parts);
          expectedObjectHash = hash.digest("hex");
        } catch (error) {
          await upload.abort().catch(() => {});
          throw error;
        }
      });
    await collect();
    markPhase("capture");
    const captured = await coordinator.capture({
      source: source.source,
      archive,
      catalog,
      key,
      frozenSource: source.sourceAttestation,
    });
    lastReport = captured;
    assert.equal(captured.complete, true);
    assert.equal(captured.rows, 196);
    assert.equal(captured.objects, objectBytes ? 33 : 32);
    await collect();
    markPhase("preflight");
    const checked = await coordinator.preflight({ archive, catalog, key });
    lastReport = checked.report;
    assert.equal(checked.report.complete, true);
    assert.equal(checked.manifest.scope.applicationTables, 91);
    await source.dispose();
    source = undefined;
    await collect();
    markPhase("restore");
    target = await createLocalBackupRuntime({ repositoryRoot: root, identity: catalog.identity });
    const restored = await coordinator.restoreFresh({
      archive,
      catalog,
      key,
      target: target.target,
      recoveryTarget: target.targetAttestation,
    });
    lastReport = restored;
    assert.equal(restored.complete, true);
    assert.equal(target.status().state, "verified");
    assert.equal(target.targetAttestation.serviceMode, "recovery");
    await collect();
    markPhase("exact-bytes");
    const lease = await target.source.lock(target.sourceAttestation);
    try {
      await target.source.inspect(catalog);
      if (objectBytes) {
        let found = false;
        for await (const metadata of target.source.objects())
          if (metadata.key === "opaque/../resource-λ.bin") {
            assert.equal(metadata.size, objectBytes);
            const hash = createHash("sha256");
            let readChunks = 0;
            for await (const bytes of target.source.objectBytes(
              metadata,
              LIMITS.objectChunkBytes,
            )) {
              hash.update(bytes);
              if (++readChunks % 4 === 0) await collect();
            }
            assert.equal(hash.digest("hex"), expectedObjectHash);
            found = true;
          }
        assert.equal(found, true);
      }
      if (rowBytes) {
        const users = catalog.tables.find((table) => table.name === "user")!;
        let found = false;
        for await (const row of target.source.rows(users, {
          rows: 1,
          encodedBytes: LIMITS.sourcePageBytes,
          oversizedSingleRowBytes: LIMITS.encodedRowBytes,
        })) {
          const cell = row.cells[users.columns.indexOf("id")]!;
          if (
            cell.type !== "text" ||
            Buffer.from(cell.bytesBase64, "base64").toString() !== "fixture-alpha-user"
          )
            continue;
          const name = row.cells[users.columns.indexOf("name")]!;
          assert.equal(name.type, "text");
          if (name.type !== "text") throw new Error("row_type");
          const bytes = Buffer.from(name.bytesBase64, "base64");
          assert.equal(bytes.length, rowBytes);
          assert.equal(
            bytes.every((value) => value === 0),
            true,
          );
          found = true;
        }
        assert.equal(found, true);
      }
    } finally {
      await lease.close();
    }
    const attestation = target.targetAttestation;
    await target.dispose();
    target = undefined;
    await collect();
    markPhase("corruption");
    const last = join(archive.directory, dataFile(checked.manifest.dataParts)),
      damaged = await readFile(last);
    damaged[damaged.length - 1] = damaged.at(-1)! ^ 1;
    await writeFile(last, damaged);
    let targetCalls = 0;
    const poison = new Proxy({} as RestoreTargetPort, {
      get() {
        targetCalls++;
        throw new Error("target_before_preflight");
      },
    });
    const rejected = await coordinator.restoreFresh({
      archive,
      catalog,
      key,
      target: poison,
      recoveryTarget: attestation,
    });
    assert.equal(rejected.complete, false);
    assert.equal(targetCalls, 0);
    markPhase("cleanup");
    await rm(directory, { recursive: true, force: true });
    await collect();
    const usage = process.resourceUsage(),
      peakRssBytes = usage.maxRSS * 1024;
    phases.push({ phase: stage, peakRssBytes });
    const result = {
      phases,
      synthetic: true,
      hosted: false,
      activation: false,
      case: caseName,
      tables: catalog.tables.length,
      rows: restored.rows,
      objects: restored.objects,
      objectBytes,
      rowBytes,
      parts: checked.manifest.dataParts,
      exactBytes: true,
      corruptionRejectedBeforeTarget: true,
      targetState: "verified",
      serviceMode: "recovery",
      peakRssBytes,
      targetPeakRssBytes: RESOURCE_POLICY.targetPeakRssBytes,
      resourceTargetMet: peakRssBytes <= RESOURCE_POLICY.targetPeakRssBytes,
      measurement: "Complete Node operation process; excludes compiler/workerd children",
      durationMilliseconds: Math.round(performance.now() - started),
      cpuMilliseconds: Math.round((usage.userCPUTime + usage.systemCPUTime) / 1000),
      runtime: {
        nodeVersion: process.versions.node,
        heapLimitBytes: getHeapStatistics().heap_size_limit,
        garbageCollection: typeof globalThis.gc === "function",
        adaptiveOptimization: !process.execArgv.includes("--no-opt"),
        optimizeForSize: process.execArgv.includes("--optimize-for-size"),
      },
    };
    process.stdout.write(JSON.stringify(result) + "\n");
    if (!result.resourceTargetMet) process.exitCode = 1;
  } finally {
    key.fill(0);
    await target?.dispose();
    await source?.dispose();
    await rm(directory, { recursive: true, force: true });
  }
}
await main().catch((error: unknown) => {
  process.stderr.write(
    `Synthetic backup resource check failed during ${stage}; no activation occurred.\n`,
  );
  process.stderr.write(JSON.stringify(backupFailureDiagnostic(error, lastReport)) + "\n");
  process.exitCode = 1;
});
