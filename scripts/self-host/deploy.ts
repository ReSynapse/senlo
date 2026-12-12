import { execFileSync } from "node:child_process";
import { readFileSync, lstatSync } from "node:fs";
import { cli, cloudflare, verifyAccount } from "./cloudflare.mjs";
import { isDeepStrictEqual } from "node:util";
import { executeD1 } from "../operator/d1.ts";
import { checkInstallation } from "./config.mjs";
import { initializeEnvironment } from "./bootstrap.ts";

const run = (...args: string[]) => execFileSync(process.execPath, args, { stdio: "inherit" });

async function deploy() {
  const product = JSON.parse(readFileSync("product.json", "utf8"));
  checkInstallation(product);
  const settings = product.environments.production;
  const name = product.name;
  const worker = name + "-production";
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length && args[0] !== "--apply"))
    throw new Error("Use npm run deploy to plan or npm run deploy -- --apply to deploy.");
  console.log(`Worker and D1: ${worker} at ${settings.url}
Private R2: ${name}-attachments-production and ${name}-erasure-journal-production
Queues: ${name}-mail-jobs-production and ${name}-mail-jobs-dlq-production
AI: ${settings.aiGateway || "disabled"}. Public registration: closed.
Apply migrates D1, initializes new installations, deploys the Worker and checks health.
Mail routing and MX records remain manual.`);
  if (!args.length) return;
  const file = ".self-host/secrets.json";
  const stat = lstatSync(file);
  if (
    !stat.isFile() ||
    stat.mode & 0o077 ||
    !isDeepStrictEqual(JSON.parse(readFileSync(".self-host/installation.json", "utf8")), {
      worker,
      account: settings.domainServices.accountId,
      database: settings.d1DatabaseId,
      url: settings.url,
    })
  )
    throw new Error("Check the installation binding and private file permissions.");
  const keys = JSON.parse(readFileSync(file, "utf8"));
  const names = [
    "BETTER_AUTH_SECRET",
    "ACCOUNT_FACTOR_KEY",
    "AUTH_SECURITY_GENERATION",
    "MAIL_OBJECT_KEY",
    "TURNSTILE_SECRET_KEY",
    "CF_REGISTRAR_TOKEN",
  ];
  if (
    Object.keys(keys).length !== names.length ||
    names.some((k) => typeof keys[k] !== "string" || !keys[k].trim()) ||
    new Set(Object.values(keys)).size !== names.length ||
    names.slice(0, 3).some((k) => !/^[\w-]{64}$/.test(keys[k])) ||
    !/^[A-Za-z0-9+/]{43}=$/.test(keys.MAIL_OBJECT_KEY)
  )
    throw new Error("Complete the six independent entries in .self-host/secrets.json.");
  function verifyTarget() {
    verifyAccount(settings.domainServices.accountId);
    const db = cloudflare("d1", "get", settings.d1DatabaseId);
    if (db.uuid !== settings.d1DatabaseId || db.name !== worker)
      throw new Error("The D1 database does not match the installation.");
  }
  run("scripts/preflight.mjs", "production");
  verifyTarget();
  run("scripts/db.mjs", "migrate", "--env", "production", "--confirm-production");
  await initializeEnvironment(keys.AUTH_SECURITY_GENERATION, (statements) =>
    executeD1("production", statements, false),
  );
  verifyTarget();
  run(cli, "deploy", "--mode", "production", "--secrets-file", file);
  run("scripts/smoke.mjs", settings.url, "production");
  console.log(`First owner setup: ${settings.url}/sign-up?owner=1`);
}

deploy().catch((error) => {
  console.error(
    error instanceof SyntaxError
      ? "Invalid JSON. Check your configuration and private files."
      : error.message,
  );
  process.exitCode = 1;
});
