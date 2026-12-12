import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { PREVIEW_DIRECTORY } from "./preview-config.mjs";

// Exercise the actual CLI and persisted Worker, with a failing Docker sentinel.
// Existing preview data is retained; only a unique local test account is added.
const sentinel = await mkdtemp(join(tmpdir(), "senlo-preview-check-"));
const marker = join(sentinel, "docker-called");
const server = createServer();
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolve);
});
const port = server.address().port;
await new Promise((resolve) => server.close(resolve));
const origin = `http://127.0.0.1:${port}`;
let child;
let output = "";
async function stop() {
  if (!child?.pid) return;
  const owned = child;
  child = undefined;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(owned.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    try {
      process.kill(-owned.pid, "SIGTERM");
    } catch {
      /* already stopped */
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
    try {
      process.kill(-owned.pid, "SIGKILL");
    } catch {
      /* already stopped */
    }
  }
}
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, () => {
    void stop().finally(() => process.exit(130));
  });
async function start() {
  output = "";
  child = spawn(process.execPath, ["scripts/preview.mjs", "--port", String(port)], {
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      PATH: `${sentinel}${delimiter}${process.env.PATH ?? ""}`,
      SENLO_DOCKER_SENTINEL: marker,
    },
  });
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (chunk) => {
      output = (output + chunk).slice(-8000);
    });
  child.on("error", (error) => {
    output += error.message;
  });
  const deadline = Date.now() + 240_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error("Preview exited before readiness.");
    try {
      const response = await fetch(`${origin}/healthz`, { signal: AbortSignal.timeout(2000) });
      if (response.ok) return;
    } catch {
      /* booting */
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("Preview did not become healthy within agent-factory's four-minute deadline.");
}
async function noDocker() {
  await assert.rejects(access(marker), { code: "ENOENT" });
}
try {
  await writeFile(
    join(sentinel, "docker"),
    '#!/bin/sh\nprintf invoked > "$SENLO_DOCKER_SENTINEL"\nexit 1\n',
    { mode: 0o700 },
  );
  await writeFile(
    join(sentinel, "docker.cmd"),
    '@echo off\r\necho invoked > "%SENLO_DOCKER_SENTINEL%"\r\nexit /b 1\r\n',
  );
  await start();
  assert.equal((await fetch(origin)).status, 200);
  const policy = await (await fetch(`${origin}/api/registration`)).json();
  assert.equal(policy.turnstileSiteKey, null);
  const metadata = await (
    await fetch(`${origin}/.well-known/oauth-authorization-server/api/auth`)
  ).json();
  assert.notEqual(metadata.client_id_metadata_document_supported, true);
  const email = `factory-${randomBytes(8).toString("hex")}@example.test`;
  const product = JSON.parse(await readFile("product.json", "utf8"));
  const signup = await fetch(`${origin}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({
      name: "Factory Preview",
      email,
      password: randomBytes(24).toString("base64url"),
      termsVersion: product.environments.development.legal?.effectiveDate,
    }),
  });
  assert.equal(
    signup.status,
    200,
    "Local signup must succeed without CAPTCHA or cloud credentials.",
  );
  const cookie = signup.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  const session = async () => {
    const response = await fetch(`${origin}/api/auth/get-session`, { headers: { cookie } });
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(
      data?.user?.email,
      email,
      "Persisted local account and session must remain valid.",
    );
  };
  await session();
  const secretsHash = async () =>
    createHash("sha256")
      .update(await readFile(join(PREVIEW_DIRECTORY, ".dev.vars")))
      .digest("hex");
  const first = await secretsHash();
  await noDocker();
  await stop();
  await start();
  assert.equal(await secretsHash(), first, "Restart must preserve signing and factor keys.");
  await session();
  await noDocker();
  console.log(
    "Preview check passed: local migrations, security initialization, signup, persistent session, stable secrets, no Docker.",
  );
} catch (error) {
  // CLI logs never contain generated keys, cookies, or request bodies.
  console.error(output);
  console.error(error instanceof Error ? error.message : "Preview check failed.");
  process.exitCode = 1;
} finally {
  await stop();
  await rm(sentinel, { recursive: true, force: true });
}
