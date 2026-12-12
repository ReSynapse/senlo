import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import reviewedTransition from "../../test/fixtures/source-date-reviewed-runtime-transition.json" with { type: "json" };

type Lock = {
  lockfileVersion: number;
  packages: Record<string, Record<string, unknown> & { dev?: boolean }>;
};
const sections = ["dependencies", "optionalDependencies", "peerDependencies"] as const;
function runtime(lock: Lock) {
  assert.equal(lock.lockfileVersion, 3);
  const root = lock.packages[""];
  assert.ok(root);
  return {
    root: Object.fromEntries(
      sections
        .filter((section) => Object.hasOwn(root, section))
        .map((section) => [section, root[section]]),
    ),
    packages: Object.fromEntries(
      Object.entries(lock.packages).filter(([path, entry]) => path !== "" && entry.dev !== true),
    ),
  };
}
// Locale-independent, recursive key order; absent root sections stay distinct
// from explicitly present nulls. No runtime record fields are discarded.
function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, entry]) => [key, ordered(entry)]),
    );
  return value;
}
const canonical = (value: unknown): string => JSON.stringify(ordered(value)) ?? "undefined";
const sha256 = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");
function changes(from: ReturnType<typeof runtime>, to: ReturnType<typeof runtime>) {
  return {
    root: sections
      .filter(
        (section) =>
          Object.hasOwn(from.root, section) !== Object.hasOwn(to.root, section) ||
          canonical(from.root[section]) !== canonical(to.root[section]),
      )
      .map((section) => ({
        section,
        from: from.root[section] ?? null,
        to: to.root[section] ?? null,
      })),
    packages: [...new Set([...Object.keys(from.packages), ...Object.keys(to.packages)])]
      .sort()
      .filter((path) => canonical(from.packages[path]) !== canonical(to.packages[path]))
      .map((path) => ({ path, from: from.packages[path] ?? null, to: to.packages[path] ?? null })),
  };
}

/** Authenticate the complete historical capture lock. Runtime records must be
 * unchanged, or match the single exact reviewed security transition. Neither
 * path changes the original historical roots or their compatibility assertions. */
export function assertHistoricalRuntimeDependencies(
  compressedHistoricalLock: Uint8Array,
  currentLock: Uint8Array,
  expectedHistoricalLockSha256: string,
) {
  const historical = gunzipSync(compressedHistoricalLock, { maxOutputLength: 1024 * 1024 });
  assert.equal(
    createHash("sha256").update(historical).digest("hex"),
    expectedHistoricalLockSha256,
    "The frozen historical dependency lock changed.",
  );
  const original = runtime(JSON.parse(historical.toString("utf8")) as Lock);
  const current = runtime(JSON.parse(new TextDecoder().decode(currentLock)) as Lock);
  if (canonical(current) === canonical(original)) return;
  const reason =
    "Runtime dependencies differ from the frozen historical source and reviewed transition.";
  assert.equal(
    reviewedTransition.format,
    "senlo-source-date-reviewed-runtime-transition-v1",
    reason,
  );
  assert.equal(reviewedTransition.historicalLockSha256, expectedHistoricalLockSha256, reason);
  assert.equal(sha256(original), reviewedTransition.historicalRuntimeSha256, reason);
  assert.equal(sha256(current), reviewedTransition.currentRuntimeSha256, reason);
  assert.deepEqual(changes(original, current), reviewedTransition.changes, reason);
}
