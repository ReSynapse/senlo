/** Derive literal expected roots with genuine frozen old code, never the compatibility path. */
import assert from "node:assert/strict";
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdtemp,
  realpath,
  mkdir,
  copyFile,
  readFile,
  writeFile,
  symlink,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const root = await realpath(fileURLToPath(new URL("../..", import.meta.url))),
  oldCommit = "b8bb087856d0735d32d3643f59a9091ef5c18d91",
  temporary = await realpath(await mkdtemp(join(tmpdir(), "senlo-frozen-source-date-")));
const git = (...args) =>
  execFileSync("git", ["-C", process.env.SOURCE_DATE_HISTORY_GIT_ROOT || root, ...args], {
    maxBuffer: 16 * 1024 * 1024,
  });
try {
  const archive = git("archive", oldCommit, "src/core", "scripts/mail-archive/sqlite-store.ts"),
    extracted = spawnSync("tar", ["-x", "-C", temporary], { input: archive, timeout: 60000 });
  assert.equal(extracted.status, 0, "Frozen planner archive extraction failed.");
  await mkdir(join(temporary, "test/support"), { recursive: true });
  await copyFile(
    join(root, "test/support/source-date-resource-fixture.ts"),
    join(temporary, "test/support/source-date-resource-fixture.ts"),
  );
  await copyFile(
    join(root, "scripts/mail-archive/capture-source-date-history.ts"),
    join(temporary, "scripts/mail-archive/capture-source-date-history.ts"),
  );
  await symlink(join(root, "node_modules"), join(temporary, "node_modules"), "dir");
  const currentLock = await readFile(join(root, "package-lock.json")),
    oldLock = git("show", oldCommit + ":package-lock.json");
  assert.deepEqual(
    currentLock,
    oldLock,
    "Historical generation requires the same pinned dependencies.",
  );
  await build({
    entryPoints: [join(temporary, "scripts/mail-archive/capture-source-date-history.ts")],
    outfile: join(temporary, "capture.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22.22",
    packages: "external",
  });
  const roots = {};
  let fixtureIdentity;
  for (const fixture of ["wide", "large-mbox"]) {
    // Seed derivation is separate evidence, not a memory-budget result. No forced legacy switch.
    const child = spawnSync(process.execPath, [join(temporary, "capture.mjs"), fixture], {
      env: { ...process.env, TZ: "America/Los_Angeles" },
      encoding: "utf8",
      timeout: 180000,
      maxBuffer: 128 * 1024,
    });
    assert.equal(child.error, undefined);
    assert.equal(child.signal, null, child.stderr);
    assert.equal(child.status, 0, child.stderr);
    const captured = JSON.parse(child.stdout);
    if (fixtureIdentity) assert.equal(captured.fixtureIdentity, fixtureIdentity);
    fixtureIdentity = captured.fixtureIdentity;
    roots[fixture] = { root: captured.root, rootSha256: captured.rootSha256 };
  }
  const artifact = {
    format: "senlo-source-date-historical-roots-v1",
    status: "captured-from-frozen-planner",
    oldCommit,
    oldPlannerBlob: git("rev-parse", oldCommit + ":src/core/mail-source-plan.ts")
      .toString()
      .trim(),
    oldDateBlob: git("rev-parse", oldCommit + ":src/core/mail-archive.ts")
      .toString()
      .trim(),
    dependencyLockSha256: createHash("sha256").update(oldLock).digest("hex"),
    fixtureModuleSha256: createHash("sha256")
      .update(await readFile(join(root, "test/support/source-date-resource-fixture.ts")))
      .digest("hex"),
    fixtureIdentity,
    timezone: "America/Los_Angeles",
    nodeVersion: process.versions.node,
    roots,
  };
  await writeFile(
    join(root, "test/fixtures/source-date-historical-roots.json"),
    JSON.stringify(artifact, null, 2) + "\n",
  );
  process.stdout.write(
    JSON.stringify({
      status: artifact.status,
      oldCommit,
      fixtureIdentity,
      roots: Object.fromEntries(
        Object.entries(roots).map(([key, value]) => [key, value.rootSha256]),
      ),
    }) + "\n",
  );
} finally {
  await rm(temporary, { recursive: true, force: true });
}
