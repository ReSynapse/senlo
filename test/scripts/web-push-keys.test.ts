import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { vapidAuthorization } from "../../src/worker/web-push.ts";
import { verifyVapid } from "../support/web-push.ts";

const script = fileURLToPath(new URL("../../scripts/web-push-keys.mjs", import.meta.url));

test("the key script prints only the public key and keeps the private key in a 0600 file", async () => {
  const directory = mkdtempSync(join(tmpdir(), "web-push-keys-"));
  try {
    const file = join(directory, "private-key");
    const run = spawnSync(process.execPath, [script, file], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    const publicKey = run.stdout.trim(),
      privateKey = readFileSync(file, "utf8");
    assert.match(publicKey, /^B[\w-]{86}$/);
    assert.match(privateKey, /^[\w-]{43}$/);
    assert.equal(run.stdout.includes(privateKey), false);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    // The pair signs a token that verifies against the printed public key.
    const verified = await verifyVapid(
      await vapidAuthorization({
        keys: { publicKey, privateKey },
        audience: "https://web.push.apple.com",
        subject: "https://example.net",
      }),
    );
    assert.equal(verified.valid, true);
    // A second run never replaces a key that subscriptions may depend on.
    const again = spawnSync(process.execPath, [script, file], { encoding: "utf8" });
    assert.notEqual(again.status, 0);
    assert.equal(readFileSync(file, "utf8"), privateKey);
    assert.notEqual(spawnSync(process.execPath, [script], { encoding: "utf8" }).status, 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
