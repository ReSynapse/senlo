import { relative, resolve } from "node:path";

/** Files that keep a process of their own in every run. Everything else shares a
 * few long-lived processes (ADR 0184). */
export const ISOLATED_TEST_FILES = Object.freeze([]);

/** Pooled files share `concurrency` processes, each loading the app and its
 * fixture runtimes once (ADR 0184). `ISOLATED_TEST_FILES` keep a process per
 * file. Phases never add or drop a selected file. */
export function testPhases(files, concurrency, root = process.cwd()) {
  const name = (file) => relative(root, resolve(root, file)).replaceAll("\\", "/");
  const isolated = (file) => ISOLATED_TEST_FILES.includes(name(file));
  return [
    { name: "pooled", concurrency, files: files.filter((file) => !isolated(file)) },
    { name: "isolated", concurrency, files: files.filter(isolated) },
  ].filter((phase) => phase.files.length > 0);
}

/** Pooled processes for `files` files: about eight files each, at least one and
 * at most eight per slot. A process accumulates heap and wiped fixture runtimes,
 * so short-lived batches cap peak memory; each still loads the app only once.
 * Measured: four files each cost more CPU without lowering the peak (ADR 0184). */
export function pooledProcesses(files, concurrency) {
  return Math.max(Math.min(concurrency, files), Math.min(concurrency * 8, Math.ceil(files / 8)));
}

/** Splits pooled files into at most `count` processes: longest recorded duration
 * first, each onto the least loaded process. Unrecorded files count as the mean.
 * Durations only balance the processes; they never select or skip a file. */
export function poolShards(files, count, durations = new Map(), root = process.cwd()) {
  const recorded = (file) =>
    durations.get(relative(root, resolve(root, file)).replaceAll("\\", "/"));
  const known = files.map(recorded).filter(Number.isFinite);
  const fallback = known.length ? known.reduce((sum, value) => sum + value, 0) / known.length : 1;
  const cost = (file) => recorded(file) ?? fallback;
  const shards = Array.from({ length: Math.max(0, Math.min(count, files.length)) }, () => ({
    load: 0,
    files: [],
  }));
  for (const file of [...files].sort((a, b) => cost(b) - cost(a) || a.localeCompare(b))) {
    const least = shards.reduce((best, shard) => (shard.load < best.load ? shard : best));
    least.files.push(file);
    least.load += cost(file);
  }
  return shards.map((shard) => shard.files);
}
