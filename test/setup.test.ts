import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { URL } from "node:url";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

const script = new URL("../scripts/setup.mjs", import.meta.url);
const files = ["product.json", "package.json", "package-lock.json"];
function fixture(run: (cwd: string) => void) {
  const cwd = mkdtempSync(join(tmpdir(), "product-setup-"));
  try {
    for (const file of files) {
      writeFileSync(join(cwd, file), readFileSync(new URL(`../${file}`, import.meta.url)));
    }
    run(cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
function setup(cwd: string, name: string) {
  return spawnSync(process.execPath, [script.pathname, name], { cwd, encoding: "utf8" });
}

test("setup updates all manifests and preserves dependency pins", () => {
  fixture((cwd) => {
    const before = JSON.parse(readFileSync(join(cwd, "package-lock.json"), "utf8"));
    assert.equal(setup(cwd, "scratch-product").status, 0);
    for (const file of files) {
      const data = JSON.parse(readFileSync(join(cwd, file), "utf8"));
      assert.equal(data.name, "scratch-product");
      if (file === "package-lock.json") {
        assert.equal(data.packages[""].name, "scratch-product");
        assert.deepEqual(data.packages[""].devDependencies, before.packages[""].devDependencies);
      }
    }
  });
});

test("setup rejects invalid names without changing manifests", () => {
  fixture((cwd) => {
    const before = files.map((file) => readFileSync(join(cwd, file), "utf8"));
    for (const name of ["", "a", "Uppercase", "bad-", "../escape", "a".repeat(41)]) {
      assert.equal(setup(cwd, name).status, 1);
      assert.deepEqual(
        files.map((file) => readFileSync(join(cwd, file), "utf8")),
        before,
      );
    }
  });
});

test("setup validates every manifest before changing any of them", () => {
  fixture((cwd) => {
    writeFileSync(join(cwd, "package-lock.json"), "invalid JSON");
    const before = files.map((file) => readFileSync(join(cwd, file), "utf8"));
    assert.notEqual(setup(cwd, "scratch-product").status, 0);
    assert.deepEqual(
      files.map((file) => readFileSync(join(cwd, file), "utf8")),
      before,
    );
  });
});

test("setup records the display name and creates a private local auth secret once", () => {
  fixture((cwd) => {
    const result = spawnSync(
      process.execPath,
      [script.pathname, "scratch-product", "Scratch", "Product"],
      {
        cwd,
        encoding: "utf8",
      },
    );
    assert.equal(result.status, 0);
    const product = JSON.parse(readFileSync(join(cwd, "product.json"), "utf8"));
    assert.equal(product.displayName, "Scratch Product");
    const vars = readFileSync(join(cwd, ".dev.vars"), "utf8");
    assert.match(vars, /^BETTER_AUTH_SECRET=[\w-]{43}\n$/);
    assert.equal(statSync(join(cwd, ".dev.vars")).mode & 0o077, 0);
    assert.equal(setup(cwd, "scratch-product").status, 0);
    assert.equal(readFileSync(join(cwd, ".dev.vars"), "utf8"), vars, "an existing secret is kept");
  });
});
