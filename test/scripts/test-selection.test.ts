import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { selectChangedTests, selectTests } from "../../scripts/test-selection.mjs";

const sources: Record<string, string> = {
  "test/app.test.ts": 'import { app } from "../src/app.ts";',
  "test/drizzle.test.ts": 'const dir = join(import.meta.dirname, "../drizzle");',
  "test/root.test.ts": 'const lock = readFileSync(join(root, "package-lock.json"));',
  "test/joined.test.ts": 'build(join(root, "src", "worker", name));',
  "test/spawn.test.ts": 'run(new URL("../scripts/tool.mjs", import.meta.url));',
  "test/template.test.ts": "read(`../fixtures/${name}.json`);",
  "test/paths.test.ts": 'if (segment === ".." || segment === "public") reject();',
  "src/app.ts": 'import { core } from "./core.js";\nexport const app = core;',
  "src/core.ts": "export const core = 1;",
  "src/worker/route.ts": "export const route = 1;",
  "scripts/tool.mjs": 'import "./helper.mjs";',
  "scripts/helper.mjs": "",
  "drizzle/0001.sql": "",
  "fixtures/a.json": "",
  "public/_headers": "",
  "package-lock.json": "",
  "docs/guide.md": "",
};
const tests = Object.keys(sources).filter((file) => file.endsWith(".test.ts"));
const select = (...changed: string[]) =>
  selectTests(tests, changed, Object.keys(sources), (file) => sources[file]!, "/repo");

test("selection follows imports, named repository paths and joined path words", () => {
  assert.deepEqual(select("src/core.ts"), ["test/app.test.ts"]);
  assert.deepEqual(select("drizzle/0001.sql"), ["test/drizzle.test.ts"]);
  assert.deepEqual(select("package-lock.json"), ["test/root.test.ts"]);
  assert.deepEqual(select("src/worker/route.ts"), ["test/joined.test.ts"]);
  assert.deepEqual(select("scripts/helper.mjs"), ["test/spawn.test.ts"]);
  assert.deepEqual(select("fixtures/b.json"), ["test/template.test.ts"]);
  assert.deepEqual(select("test/paths.test.ts"), ["test/paths.test.ts"]);
  // `".."` names the folder holding the file, and a bare word outside a path
  // call is not a path: neither selects the test.
  assert.deepEqual(select("public/_headers", "docs/guide.md"), []);
});

function git(root: string, ...args: string[]) {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

test("changed-test selection runs everything in CI, without a base, without changes or after a global change", async () => {
  const root = await mkdtemp(join(tmpdir(), "senlo-selection-"));
  try {
    const write = async (file: string, text: string) => {
      await mkdir(dirname(join(root, file)), { recursive: true });
      await writeFile(join(root, file), text);
    };
    for (const [file, text] of Object.entries(sources)) await write(file, text);
    git(root, "init", "-q", "-b", "work");
    git(root, "-c", "user.name=t", "-c", "user.email=t@example.test", "add", ".");
    git(root, "-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-qm", "base");
    const local = {} as Record<string, string | undefined>;
    assert.deepEqual(selectChangedTests(tests, root, local), {
      files: tests,
      reason: "no origin/main or main to compare with",
    });
    git(root, "branch", "main");
    assert.equal(selectChangedTests(tests, root, local).reason, "no changes since the base");
    await write("src/core.ts", "export const core = 2;");
    await write("scripts/new.mjs", "");
    const selected = selectChangedTests(tests, root, local);
    assert.deepEqual(selected.files, ["test/app.test.ts"]);
    assert.equal(selected.changed, 2);
    assert.equal(selectChangedTests(tests, root, { CI: "true" }).reason, "CI runs every file");
    assert.equal(selectChangedTests(tests, root, { WORKERS_CI: "1" }).files, tests);
    await write("package.json", "{}");
    assert.equal(selectChangedTests(tests, root, local).reason, "package.json changed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
