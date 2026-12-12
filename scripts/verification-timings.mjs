import { mkdir, mkdtemp, lstat, realpath, open, readdir, readFile, stat } from "node:fs/promises";
import { join, resolve, dirname, basename, relative, isAbsolute } from "node:path";

async function directory(path) {
  await mkdir(path, { mode: 0o700 }).catch((error) => {
    if (error.code !== "EEXIST") throw error;
  });
  const entry = await lstat(path);
  if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error("timing_directory");
}

/** Outputs stay in a fresh private directory below ignored work/verification. */
export async function timingArtifacts(kind, options = {}) {
  if (!/^(verify|test(-[a-z]+\d*)?)$/.test(kind)) throw new Error("timing_kind");
  const root = await realpath(options.root ?? process.cwd());
  const work = join(root, "work"),
    base = join(work, "verification");
  await directory(work);
  await directory(base);
  let output;
  if (options.directory) {
    output = resolve(options.directory);
    if (dirname(output) !== base || !/^run-[A-Za-z0-9-]+$/.test(basename(output)))
      throw new Error("timing_directory");
    const entry = await lstat(output);
    if (!entry.isDirectory() || entry.isSymbolicLink() || (entry.mode & 0o077) !== 0)
      throw new Error("timing_directory");
  } else output = await mkdtemp(join(base, "run-"));
  const events = await open(join(output, `${kind}-events.jsonl`), "wx", 0o600);
  let closed = false;
  let writes = Promise.resolve();
  return {
    directory: output,
    write(value) {
      const line = JSON.stringify(value) + "\n";
      writes = writes.then(() => events.appendFile(line));
      return writes;
    },
    async finish(value) {
      try {
        await writes;
        const summary = await open(join(output, `${kind}-summary.json`), "wx", 0o600);
        try {
          await summary.writeFile(JSON.stringify(value, null, 2) + "\n");
        } finally {
          await summary.close();
        }
      } finally {
        if (!closed) {
          closed = true;
          await events.close();
        }
      }
    },
  };
}

const countKeys = [
  "tests",
  "passed",
  "failed",
  "cancelled",
  "skipped",
  "todo",
  "suites",
  "topLevel",
];

/** Consume only Node's summaries: nested durations and raw diagnostics are excluded.
 * A pooled process (`--experimental-test-isolation=none`) reports no per-file
 * summary, so each such file's row is rebuilt from its tests' results: counted as
 * Node counts them, with the file's top-level test durations as its duration. */
export function testTimingCollector(root = process.cwd()) {
  const files = new Map();
  const observed = new Map();
  let overall = null,
    unrecognized = 0;
  const relativeFile = (path) => {
    if (typeof path !== "string") return null;
    const file = relative(resolve(root), resolve(root, path)).replaceAll("\\", "/");
    const controls = [...file].some(
      (char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127,
    );
    return !file || file.startsWith("../") || isAbsolute(file) || controls ? null : file;
  };
  function observe(event) {
    const data = event.data;
    const file = relativeFile(data?.file);
    if (!file || !Number.isSafeInteger(data.nesting)) return;
    let row = observed.get(file);
    if (!row) {
      row = {
        file,
        durationMilliseconds: 0,
        success: true,
        counts: Object.fromEntries(countKeys.map((name) => [name, 0])),
      };
      observed.set(file, row);
    }
    const { counts } = row;
    if (data.nesting === 0) {
      counts.topLevel++;
      const duration = data.details?.duration_ms;
      if (Number.isFinite(duration) && duration >= 0) row.durationMilliseconds += duration;
    }
    if (data.details?.type === "suite") {
      counts.suites++;
      return;
    }
    counts.tests++;
    const failure = data.details?.error?.failureType;
    if (data.skip !== undefined && data.skip !== false) counts.skipped++;
    else if (data.todo !== undefined && data.todo !== false) counts.todo++;
    else if (event.type === "test:pass") counts.passed++;
    else if (failure === "cancelledByParent" || failure === "testTimeoutFailure")
      counts.cancelled++;
    else counts.failed++;
    row.success = counts.failed === 0 && counts.cancelled === 0;
  }
  return {
    accept(event) {
      if (event.type === "test:pass" || event.type === "test:fail") {
        observe(event);
        return null;
      }
      if (event.type !== "test:summary") return null;
      const data = event.data;
      if (
        !data ||
        !Number.isFinite(data.duration_ms) ||
        data.duration_ms < 0 ||
        typeof data.success !== "boolean" ||
        !data.counts
      ) {
        unrecognized++;
        return null;
      }
      const counts = {};
      for (const name of countKeys) {
        const value = data.counts[name];
        if (!Number.isSafeInteger(value) || value < 0) {
          unrecognized++;
          return null;
        }
        counts[name] = value;
      }
      const row = { durationMilliseconds: data.duration_ms, success: data.success, counts };
      if (data.file === undefined) {
        overall = row;
        return { type: "suite", ...row };
      }
      const file = relativeFile(data.file);
      if (!file) {
        unrecognized++;
        return null;
      }
      files.set(file, { file, ...row });
      return { type: "file", file, ...row };
    },
    snapshot() {
      return {
        schemaVersion: 1,
        complete: overall !== null && unrecognized === 0,
        success: overall?.success ?? null,
        durationMilliseconds: overall?.durationMilliseconds ?? null,
        counts: overall?.counts ?? null,
        unrecognizedSummaries: unrecognized,
        files: [
          ...files.values(),
          ...[...observed.values()].filter(({ file }) => !files.has(file)),
        ].sort(
          (a, b) => b.durationMilliseconds - a.durationMilliseconds || a.file.localeCompare(b.file),
        ),
      };
    },
  };
}

/** Phases run one after another, so their suite durations add up to the test
 * wall time. The result stays incomplete unless every phase summary is complete,
 * and fails if any phase failed or its process exited nonzero. */
export function mergeTestSummaries(phases) {
  const summaries = phases.map(({ summary }) =>
    summary?.schemaVersion === 1 && Array.isArray(summary.files) ? summary : null,
  );
  const complete = phases.length > 0 && summaries.every((summary) => summary?.complete === true);
  const counts = summaries.every((summary) => summary?.counts)
    ? Object.fromEntries(
        countKeys.map((name) => [
          name,
          summaries.reduce((total, summary) => total + summary.counts[name], 0),
        ]),
      )
    : null;
  const durations = summaries.map((summary) => summary?.durationMilliseconds);
  return {
    schemaVersion: 1,
    complete,
    success: complete
      ? phases.every(({ status }, index) => status === 0 && summaries[index].success === true)
      : null,
    durationMilliseconds: durations.every(Number.isFinite)
      ? durations.reduce((total, duration) => total + duration, 0)
      : null,
    counts,
    unrecognizedSummaries: summaries.reduce(
      (total, summary) =>
        total +
        (Number.isSafeInteger(summary?.unrecognizedSummaries) ? summary.unrecognizedSummaries : 0),
      0,
    ),
    streamEnded: complete,
    files: summaries
      .flatMap((summary) => summary?.files ?? [])
      .map(({ file, durationMilliseconds, success, counts }) => ({
        file,
        durationMilliseconds,
        success,
        counts,
      }))
      .sort(
        (a, b) => b.durationMilliseconds - a.durationMilliseconds || a.file.localeCompare(b.file),
      ),
    phases: phases.map(({ name, concurrency, status }, index) => ({
      name,
      concurrency,
      status,
      complete: summaries[index]?.complete === true,
      success: summaries[index]?.success ?? null,
      durationMilliseconds: summaries[index]?.durationMilliseconds ?? null,
      files: summaries[index]?.files.length ?? 0,
    })),
  };
}

/** Newest recorded duration per file across the latest runs in work/verification.
 * Missing or unreadable history is an empty map. */
export async function recordedFileDurations(root = process.cwd(), runs = 20) {
  const base = join(await realpath(root), "work", "verification");
  const entries = await readdir(base, { withFileTypes: true }).catch(() => []);
  const summaries = await Promise.all(
    entries
      .filter((entry) => entry.isDirectory() && /^run-[A-Za-z0-9-]+$/.test(entry.name))
      .map(async (entry) => {
        const path = join(base, entry.name, "test-summary.json");
        return stat(path).then(
          (info) => ({ path, modified: info.mtimeMs }),
          () => null,
        );
      }),
  );
  const durations = new Map();
  for (const { path } of summaries
    .filter(Boolean)
    .sort((a, b) => b.modified - a.modified)
    .slice(0, runs)) {
    const summary = await readFile(path, "utf8")
      .then(JSON.parse)
      .catch(() => null);
    for (const row of Array.isArray(summary?.files) ? summary.files : [])
      if (
        typeof row?.file === "string" &&
        Number.isFinite(row.durationMilliseconds) &&
        !durations.has(row.file)
      )
        durations.set(row.file, row.durationMilliseconds);
  }
  return durations;
}
