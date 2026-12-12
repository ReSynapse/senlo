import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { PREVIEW_DIRECTORY } from "./preview-config.mjs";

const LOCAL_DATABASE = "00000000-0000-4000-8000-000000000000";
const LOCAL_GENERATION = "local-development-v1";

/** Stable private keys for this preview only; never read or modify root .dev.vars. */
export async function initializePreviewSecrets(root) {
  const directory = resolve(root, PREVIEW_DIRECTORY);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, ".dev.vars");
  try {
    await writeFile(
      file,
      `BETTER_AUTH_SECRET=${randomBytes(32).toString("base64url")}\n` +
        `AUTH_SECURITY_GENERATION=${LOCAL_GENERATION}\n` +
        `ACCOUNT_FACTOR_KEY=${randomBytes(32).toString("base64url")}\n`,
      { flag: "wx", mode: 0o600 },
    );
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  const contents = await readFile(file, "utf8");
  for (const name of ["BETTER_AUTH_SECRET", "ACCOUNT_FACTOR_KEY"]) {
    const value = new RegExp(`^${name}=([^\\r\\n]+)$`, "m").exec(contents)?.[1];
    if (!value || value.length < 32)
      throw new Error(
        `Preview ${name} is missing or invalid; existing secrets were left untouched.`,
      );
  }
  if (!contents.split(/\r?\n/).includes(`AUTH_SECURITY_GENERATION=${LOCAL_GENERATION}`))
    throw new Error(
      "Preview security generation is invalid; existing secrets were left untouched.",
    );
  return { directory, state: join(directory, "state") };
}

/** Migrate and bind security before starting the real Worker and web app. */
export async function startPreview({ root = process.cwd(), env = process.env, port, run } = {}) {
  const selectedPort = Number(port ?? env.PORT ?? 5173);
  if (!Number.isSafeInteger(selectedPort) || selectedPort < 1024 || selectedPort > 65535)
    throw new Error("Choose a preview port between 1024 and 65535.");
  const product = JSON.parse(await readFile(join(root, "product.json"), "utf8"));
  if (product.environments?.development?.d1DatabaseId !== LOCAL_DATABASE)
    throw new Error("Factory preview requires the reserved local development database.");
  const { state } = await initializePreviewSecrets(root);
  const localEnv = {
    ...env,
    NODE_ENV: "development",
    SENLO_FACTORY_PREVIEW: "1",
    SENLO_LOCAL_STATE_DIR: state,
    CLOUDFLARE_VITE_FORCE_LOCAL: "true",
    PORT: String(selectedPort),
  };
  for (const name of ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_API_KEY", "CLOUDFLARE_EMAIL"])
    delete localEnv[name];
  const options = { cwd: root, env: localEnv };
  await run(["scripts/db.mjs", "migrate"], options);
  await run(["--import", "tsx", "scripts/account-security/initialize-local.ts"], options);
  const vite = join(
    dirname(fileURLToPath(import.meta.resolve("vite/package.json"))),
    "bin/vite.js",
  );
  console.log(`Starting local factory preview on http://127.0.0.1:${selectedPort}`);
  await run([vite, "--mode", "development"], options);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let active;
  let stopped = false;
  const stop = (signal) => {
    stopped = true;
    active?.kill(signal);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    const { values } = parseArgs({ options: { port: { type: "string" } } });
    await startPreview({
      port: values.port,
      run: (args, options) =>
        new Promise((resolveRun, reject) => {
          if (stopped) return reject(new Error("Preview startup interrupted."));
          active = spawn(process.execPath, args, { ...options, stdio: "inherit" });
          active.once("error", reject);
          active.once("exit", (code, signal) => {
            active = undefined;
            if (code === 0 && !signal && !stopped) resolveRun();
            else reject(new Error("Preview process stopped before completing."));
          });
        }),
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Preview startup failed.");
    process.exitCode = 1;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}
