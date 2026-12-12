import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { initializePreviewSecrets, startPreview } from "../../scripts/preview.mjs";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "senlo-preview-"));
  await writeFile(
    join(root, "product.json"),
    JSON.stringify({
      environments: { development: { d1DatabaseId: "00000000-0000-4000-8000-000000000000" } },
    }),
  );
  return root;
}

test("preview restarts retain their keys without reading or modifying ordinary development secrets", async () => {
  const root = await fixture();
  try {
    const ordinary = join(root, ".dev.vars");
    await writeFile(ordinary, "unrelated-development-secrets\n");
    const first = await initializePreviewSecrets(root);
    const vars = join(first.directory, ".dev.vars");
    const contents = await readFile(vars, "utf8");
    assert.match(contents, /^BETTER_AUTH_SECRET=[A-Za-z0-9_-]{43}$/m);
    assert.match(contents, /^ACCOUNT_FACTOR_KEY=[A-Za-z0-9_-]{43}$/m);
    const keys = contents
      .split("\n")
      .filter((line) => /SECRET=|KEY=/.test(line))
      .map((line) => line.split("=")[1]);
    assert.notEqual(keys[0], keys[1]);
    await initializePreviewSecrets(root);
    assert.equal(await readFile(vars, "utf8"), contents);
    assert.equal(await readFile(ordinary, "utf8"), "unrelated-development-secrets\n");
    if (process.platform !== "win32") assert.equal((await stat(vars)).mode & 0o777, 0o600);
    await writeFile(vars, "incomplete-preview-file\n");
    await assert.rejects(initializePreviewSecrets(root), /left untouched/);
    assert.equal(await readFile(vars, "utf8"), "incomplete-preview-file\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("preview uses one isolated local state for migrations, security and the server, in order", async () => {
  const root = await fixture();
  try {
    const calls: string[][] = [];
    await startPreview({
      root,
      env: { PORT: "5299", CLOUDFLARE_API_TOKEN: "never-forward-this" },
      run: async (args, options) => {
        calls.push(args);
        assert.equal(options.cwd, root);
        assert.equal(options.env.SENLO_FACTORY_PREVIEW, "1");
        assert.equal(options.env.PORT, "5299");
        assert.equal(options.env.CLOUDFLARE_API_TOKEN, undefined);
        assert.equal(
          options.env.SENLO_LOCAL_STATE_DIR,
          join(root, ".cloudflare/factory-preview/state"),
        );
      },
    });
    assert.deepEqual(calls[0], ["scripts/db.mjs", "migrate"]);
    assert.deepEqual(calls[1], ["--import", "tsx", "scripts/account-security/initialize-local.ts"]);
    assert.equal(calls[2]?.at(-1), "development");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("failed account-security initialization prevents the server from starting", async () => {
  const root = await fixture();
  try {
    let calls = 0;
    await assert.rejects(
      startPreview({
        root,
        run: async () => {
          if (++calls === 2) throw new Error("security initialization refused");
        },
      }),
      /security initialization refused/,
    );
    assert.equal(calls, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("invalid ports and non-reserved databases fail before creating preview state", async () => {
  const root = await fixture();
  try {
    const run = async () => {
      throw new Error("must not launch");
    };
    for (const port of ["0", "80", "65536", "NaN", "5173.5"])
      await assert.rejects(startPreview({ root, port, run }), /preview port/);
    await writeFile(
      join(root, "product.json"),
      JSON.stringify({ environments: { development: { d1DatabaseId: "hosted-id" } } }),
    );
    await assert.rejects(startPreview({ root, run }), /reserved local/);
    await assert.rejects(stat(join(root, ".cloudflare")), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
