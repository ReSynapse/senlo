/** Synthetic local rehearsal only. Never opens an existing service's storage. */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { getHeapStatistics } from "node:v8";
import { loadTrustedCatalog } from "./catalog.ts";
import { canonicalJson, digest, RESOURCE_POLICY, type BoundedReport } from "./format.ts";
import { backupFailureDiagnostic } from "./diagnostic.ts";
import { LocalArchiveFiles } from "./fs.ts";
import { createLocalBackupRuntime } from "./local.ts";
import { coordinator } from "./coordinator.ts";
import { seedWholeServiceBackupFixture } from "../../test/support/service-backup-seed.ts";
import { releaseTransientMemory as collect } from "./resource.ts";

declare const SENLO_BACKUP_REPOSITORY_ROOT: string;
const repositoryRoot =
  typeof SENLO_BACKUP_REPOSITORY_ROOT === "string"
    ? SENLO_BACKUP_REPOSITORY_ROOT
    : fileURLToPath(new URL("../..", import.meta.url));
let lastReport: BoundedReport | undefined;
function git(...args: string[]) {
  return execFileSync("git", args, {
    cwd: repositoryRoot,
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
  }).trim();
}
function clean() {
  if (git("status", "--porcelain")) throw new Error("rehearsal_requires_clean_checkout");
}
async function bundleIdentity() {
  const root = join(repositoryRoot, ".cloudflare/output/v0/workers/default/bundle");
  const files: { path: string; sha256: string }[] = [];
  let bytes = 0;
  async function walk(relative: string) {
    for (const name of (await readdir(join(root, relative))).sort()) {
      const path = relative ? `${relative}/${name}` : name;
      const stats = await lstat(join(root, path));
      if (stats.isSymbolicLink()) throw new Error("bundle_symlink");
      if (stats.isDirectory()) await walk(path);
      else {
        if (!stats.isFile() || stats.size > 64 * 1024 * 1024 || files.length >= 512)
          throw new Error("bundle_bound");
        bytes += stats.size;
        if (bytes > 64 * 1024 * 1024) throw new Error("bundle_bound");
        files.push({ path, sha256: digest(await readFile(join(root, path))) });
      }
    }
  }
  await walk("");
  if (!files.some((file) => file.path === "index.js")) throw new Error("bundle_missing");
  return Buffer.from(canonicalJson(files));
}

async function main() {
  const started = performance.now();
  if (process.argv.length === 3 && process.argv[2] === "--help") {
    process.stdout.write(
      "Usage: npm run backup:rehearse -- /absolute/new-directory\nBuilds this clean checkout; captures and restores only synthetic isolated D1/R2.\nWrites private encrypted archive, independent rehearsal.key and report. No deployment or activation.\n",
    );
    return;
  }
  const directory = process.argv[2];
  if (
    process.argv.length !== 3 ||
    !directory ||
    !isAbsolute(directory) ||
    normalize(directory) !== directory ||
    (await realpath(dirname(directory))) !== dirname(directory)
  )
    throw new Error("rehearsal_directory_invalid");
  clean();
  const commit = git("rev-parse", "HEAD"),
    tree = git("rev-parse", "HEAD^{tree}");
  execFileSync("npm", ["run", "build"], { cwd: repositoryRoot, stdio: "inherit" });
  clean();
  if (git("rev-parse", "HEAD") !== commit) throw new Error("source_changed");
  const catalog = loadTrustedCatalog(repositoryRoot, {
    gitCommit: commit,
    gitTree: tree,
    workerBundleBytes: await bundleIdentity(),
    nonsecretConfigBytes: Buffer.from(
      canonicalJson({
        kind: "synthetic-local-rehearsal",
        serviceMode: "recovery",
        applicationIngress: false,
        providerBindings: false,
      }),
    ),
  });
  await collect();
  await mkdir(directory, { mode: 0o700 });
  if (((await lstat(directory)).mode & 0o777) !== 0o700)
    throw new Error("rehearsal_directory_mode");
  const key = randomBytes(32);
  let source: Awaited<ReturnType<typeof createLocalBackupRuntime>> | undefined;
  let target: Awaited<ReturnType<typeof createLocalBackupRuntime>> | undefined;
  try {
    await writeFile(join(directory, "rehearsal.key"), key, { flag: "wx", mode: 0o600 });
    source = await createLocalBackupRuntime({ repositoryRoot, identity: catalog.identity });
    await source.initialize(catalog);
    await collect();
    await source.mutateOffline(seedWholeServiceBackupFixture);
    await collect();
    const archive = new LocalArchiveFiles(join(directory, "archive"));
    const capture = await coordinator.capture({
      source: source.source,
      archive,
      catalog,
      key,
      frozenSource: source.sourceAttestation,
    });
    lastReport = capture;
    if (!capture.complete) throw new Error("capture_failed");
    await collect();
    const checked = await coordinator.preflight({ archive, catalog, key });
    lastReport = checked.report;
    await source.dispose();
    source = undefined;
    await collect();
    target = await createLocalBackupRuntime({ repositoryRoot, identity: catalog.identity });
    const restore = await coordinator.restoreFresh({
      archive,
      catalog,
      key,
      target: target.target,
      recoveryTarget: target.targetAttestation,
    });
    lastReport = restore;
    if (!restore.complete || target.status().state !== "verified")
      throw new Error("restore_failed");
    const targetState = target.status().state;
    await target.dispose();
    target = undefined;
    await collect();
    clean();
    if (git("rev-parse", "HEAD") !== commit) throw new Error("source_changed");
    const runtimeBundleSha256 = digest(await readFile(fileURLToPath(import.meta.url))),
      peakRssBytes = process.resourceUsage().maxRSS * 1024;
    const report = {
      format: "senlo-synthetic-service-rehearsal-v1",
      synthetic: true,
      hosted: false,
      activation: false,
      identity: catalog.identity,
      capture,
      preflight: checked.report,
      restore,
      targetState,
      serviceMode: "recovery",
      peakRssBytes,
      resourceMeasurement:
        "Complete Node operation process; excludes compiler/build/workerd children",
      durationMilliseconds: Math.round(performance.now() - started),
      runtime: {
        nodeVersion: process.versions.node,
        heapLimitBytes: getHeapStatistics().heap_size_limit,
        garbageCollection: typeof globalThis.gc === "function",
        bundled: typeof SENLO_BACKUP_REPOSITORY_ROOT === "string",
        adaptiveOptimization: !process.execArgv.includes("--no-opt"),
        optimizeForSize: process.execArgv.includes("--optimize-for-size"),
        bundleSha256: runtimeBundleSha256,
      },
      resourceTargetBytes: RESOURCE_POLICY.targetPeakRssBytes,
      resourceTargetMet: peakRssBytes <= RESOURCE_POLICY.targetPeakRssBytes,
    };
    await writeFile(join(directory, "report.json"), `${canonicalJson(report)}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    process.stdout.write(`${JSON.stringify(report)}\n`);
    if (!report.resourceTargetMet) {
      process.stderr.write(
        "Recovery content verified, but the memory target was exceeded. No activation occurred.\n",
      );
      process.exitCode = 1;
    }
  } finally {
    key.fill(0);
    await target?.dispose();
    await source?.dispose();
  }
}
await main().catch((error: unknown) => {
  process.stderr.write(
    "Synthetic service rehearsal failed; no activation occurred. Partial output is incomplete evidence.\n",
  );
  process.stderr.write(JSON.stringify(backupFailureDiagnostic(error, lastReport)) + "\n");
  process.exitCode = 1;
});
