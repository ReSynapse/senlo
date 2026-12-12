import { spawn } from "node:child_process";
import { globSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Partition the planned files (by default the whole tier), independently of timing caches. */
export function testShard(files, index, count) {
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(count) || index < 1 || index > count)
    throw new Error("Expected a shard index and count with 1 <= index <= count");
  const sorted = [...files].sort();
  if (count > sorted.length) throw new Error("A CI shard must contain at least one test file");
  return sorted.filter((_, position) => position % count === index - 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Verify passes the files its plan selected (scripts/ci-plan.mjs); else the whole tier.
  const planned = process.env.CI_TEST_FILES ? JSON.parse(process.env.CI_TEST_FILES) : null;
  const files = testShard(
    planned ?? globSync("test/**/*.test.ts"),
    Number(process.argv[2]),
    Number(process.argv[3]),
  );
  console.log(`[test] CI shard ${process.argv[2]}/${process.argv[3]}: ${files.length} files`);
  const child = spawn(process.execPath, ["scripts/test.mjs", ...files], { stdio: "inherit" });
  child.once("error", (error) => {
    console.error(error);
    process.exitCode = 1;
  });
  child.once("exit", (code, signal) => {
    process.exitCode = signal ? 1 : (code ?? 1);
  });
}
