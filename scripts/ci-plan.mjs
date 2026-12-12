import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  globSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SELECT_ALL_FILES, selectTests } from "./test-selection.mjs";

/** GitHub Verify runs only the work a change can reach (ADR 0264). Workers
 * Builds still runs the whole default test tier before every deploy. */

/** Changes to CI itself or to how tests are chosen and run: everything runs. */
export const RUN_ALL_FILES = Object.freeze([
  ".github/workflows/verify.yml",
  "scripts/ci-plan.mjs",
  "scripts/ci-test-shard.mjs",
  "scripts/test-phases.mjs",
  "scripts/test-selection.mjs",
  "scripts/test.mjs",
]);

/** Paths the Worker, the web client and the browser harness never load. */
const BROWSER_INERT = [
  /^docs\//,
  /^skills\//,
  /^\.agents\//,
  /^\.claude\//,
  /^apps\/mobile\//,
  /^tophat\/(hidden|captured)\//,
];
const browserInert = (file) =>
  BROWSER_INERT.some((pattern) => pattern.test(file)) ||
  (file.endsWith(".md") && !file.startsWith("src/"));

/** The mobile check typechecks and bundles the app with shared core. */
const reachesMobile = (file) =>
  file.startsWith("apps/mobile/") ||
  file.startsWith("src/core/") ||
  SELECT_ALL_FILES.includes(file) ||
  /^tsconfig[\w.]*\.json$/.test(file);

/** Test files to run: the whole tier, or those that can reach a change (ADR 0187). */
export function planTests({ changes, tier, reached }) {
  const global = changes.find(({ file }) => SELECT_ALL_FILES.includes(file));
  if (global) return { files: tier, reason: `${global.file} changed` };
  return {
    files: reached(changes.map(({ file }) => file)),
    reason: `${changes.length} changed files`,
  };
}

/**
 * Default flows to walk, or `all`. A flow runs when its own code reaches a
 * change, or when it loaded a changed client file on its last passing walk
 * (`reach`). A changed client file no recorded flow loaded, a missing record,
 * and any change outside the client, flows and inert paths run every flow.
 */
export function planFlows({ changes, flows, reach, reached }) {
  const relevant = changes.filter(({ file }) => !browserInert(file));
  if (!relevant.length) return { files: [], reason: "no change reaches the browser" };
  const selected = new Set();
  const loaded = reach ? new Set(Object.values(reach).flat()) : new Set();
  let client = false;
  for (const { status, file } of relevant) {
    const own = reached([file]);
    own.forEach((flow) => selected.add(flow));
    if (file.startsWith("test/")) continue;
    if (file.startsWith("tophat/")) {
      // Flow code reaches only the flows that import it; the runner reaches all.
      if (own.length || (status === "D" && file.startsWith("tophat/flows/"))) continue;
      return { all: true, reason: `${file} changed` };
    }
    if (!file.startsWith("src/web/")) return { all: true, reason: `${file} changed` };
    if (!reach) return { all: true, reason: "no recorded flow reach" };
    client = true;
    // A new file is reached only through a changed importer.
    if (status === "A") continue;
    if (!loaded.has(file)) return { all: true, reason: `no recorded flow loaded ${file}` };
    for (const [flow, modules] of Object.entries(reach))
      if (modules.includes(file)) selected.add(flow);
  }
  // A flow with no passing record may load anything.
  if (client) for (const flow of flows) if (!reach?.[flow]) selected.add(flow);
  const files = [...selected].filter((flow) => flows.includes(flow)).sort();
  return { files, reason: `${relevant.length} changes reach the browser` };
}

/** Runner counts: one test runner per 120 files (up to 2), one browser runner per 27 flows (up to 3). */
export function shardCount(count, perShard, max) {
  return Math.min(max, Math.ceil(count / perShard));
}

/** The jobs Verify runs for a change; `changes` null means no usable base. */
export function planCi({ changes, tier, flows, reach, reachedTests, reachedFlows }) {
  const everything = !changes
    ? "no base commit to compare with"
    : !changes.length
      ? "no changed files"
      : changes.find(({ file }) => RUN_ALL_FILES.includes(file))?.file;
  const tests = everything
    ? { files: tier, reason: everything }
    : planTests({ changes, tier, reached: reachedTests });
  const browser = everything
    ? { all: true, reason: everything }
    : planFlows({ changes, flows, reach, reached: reachedFlows });
  const flowCount = browser.all ? flows.length : browser.files.length;
  return {
    reason: everything ? `${everything}: everything runs` : null,
    mobile: Boolean(everything) || changes.some(({ file }) => reachesMobile(file)),
    tests: { ...tests, shards: shardCount(tests.files.length, 120, 2) },
    tophat: { ...browser, shards: shardCount(flowCount, 27, 3) },
  };
}

/**
 * The next reach record after a walk: passing flows record what they loaded;
 * planned flows that failed, were skipped or never reported lose their record,
 * so the next client change walks them again.
 */
export function mergeReach(previous, fragments, planned) {
  const next = planned === "all" ? {} : { ...previous };
  if (planned !== "all") for (const flow of planned) delete next[flow];
  for (const fragment of fragments)
    for (const { file, ok, modules } of fragment.ran ?? [])
      if (ok) next[file] = [...modules].sort();
  return Object.fromEntries(Object.entries(next).sort(([a], [b]) => (a < b ? -1 : 1)));
}

function git(args) {
  const result = spawnSync("git", args, { encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : null;
}

/**
 * Base for the change. A pull request compares with its merge base. A push to
 * main compares with the newest commit whose Verify run passed, so changes from
 * cancelled or failed runs stay in the diff until a run passes with them.
 */
async function baseCommit(environment) {
  if (environment.GITHUB_EVENT_NAME === "pull_request")
    return git(["merge-base", "HEAD", `origin/${environment.GITHUB_BASE_REF}`]);
  const { GITHUB_API_URL: api, GITHUB_REPOSITORY: repository, GITHUB_TOKEN: token } = environment;
  if (!api || !repository || !token) return null;
  const response = await fetch(
    `${api}/repos/${repository}/actions/workflows/verify.yml/runs?branch=main&event=push&status=success&per_page=30`,
    { headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" } },
  ).catch(() => null);
  if (!response?.ok) return null;
  const { workflow_runs: runs = [] } = await response.json();
  for (const { head_sha: sha } of runs)
    if (/^[0-9a-f]{40}$/.test(sha) && git(["merge-base", "--is-ancestor", sha, "HEAD"]) !== null)
      return sha;
  return null;
}

function changedSince(base) {
  const diff = base && git(["diff", "--name-status", "--no-renames", base, "HEAD"]);
  if (diff === null || !base) return null;
  return diff
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [status, file] = line.split("\t");
      return { status: status[0], file };
    });
}

function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback;
  }
}

async function plan(reachPath) {
  const universe = (git(["ls-files"]) ?? "").split("\n").filter(Boolean);
  const read = (file) => readFileSync(file, "utf8");
  const tier = globSync("test/**/*.test.ts").sort();
  const flows = globSync("tophat/flows/*.ts").sort();
  const base = await baseCommit(process.env);
  const result = planCi({
    changes: changedSince(base),
    tier,
    flows,
    reach: readJson(reachPath, null)?.flows ?? null,
    reachedTests: (changed) => selectTests(tier, changed, universe, read),
    reachedFlows: (changed) => selectTests(flows, changed, universe, read),
  });
  const shards = (count) => JSON.stringify(Array.from({ length: count }, (_, i) => i + 1));
  const outputs = {
    mobile: String(result.mobile),
    test_shards: shards(result.tests.shards),
    test_files: JSON.stringify(result.tests.files),
    tophat_shards: shards(result.tophat.shards),
    tophat_planned: result.tophat.all ? "all" : JSON.stringify(result.tophat.files),
    tophat_args: result.tophat.all
      ? ""
      : result.tophat.files.map((file) => `--flow-file ${file}`).join(" "),
  };
  const flowCount = result.tophat.all ? `all ${flows.length}` : result.tophat.files.length;
  const summary = [
    `### Verify plan`,
    ``,
    `- Base: ${base ?? "none"}`,
    `- Tests: ${result.tests.files.length} of ${tier.length} files on ${result.tests.shards} runners (${result.tests.reason})`,
    `- Tophat: ${flowCount} flows on ${result.tophat.shards} runners (${result.tophat.reason})`,
    `- Mobile: ${result.mobile ? "runs" : "skipped"}`,
    ``,
  ].join("\n");
  console.log(summary);
  if (process.env.GITHUB_OUTPUT)
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      Object.entries(outputs)
        .map(([key, value]) => `${key}=${value}\n`)
        .join(""),
    );
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command = "plan", reachPath = "work/ci/tophat-reach.json", ...fragments] =
    process.argv.slice(2);
  if (command === "plan") await plan(reachPath);
  else if (command === "merge-reach") {
    const planned = process.env.TOPHAT_PLANNED || "all";
    const flows = mergeReach(
      readJson(reachPath, { flows: {} }).flows ?? {},
      fragments.filter(existsSync).map((path) => readJson(path, {})),
      planned === "all" ? "all" : JSON.parse(planned),
    );
    mkdirSync(dirname(reachPath), { recursive: true });
    writeFileSync(reachPath, `${JSON.stringify({ version: 1, flows }, null, 2)}\n`);
    console.log(`[ci] tophat reach records ${Object.keys(flows).length} flows`);
  } else throw new Error(`Unknown command ${command}; use plan or merge-reach`);
}
