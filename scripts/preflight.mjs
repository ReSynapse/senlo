// Refuses to deploy an environment that is not fully configured, and reminds
// the operator of the steps a deploy does not perform. See docs/release.md.
import { readdirSync, readFileSync } from "node:fs";
import { checkInstallation } from "./self-host/config.mjs";

const environment = process.argv[2];
const product = JSON.parse(readFileSync("product.json", "utf8"));
const settings = product.environments?.[environment];
const problems = [];

if (!settings || environment === "development") {
  problems.push(`"${environment}" is not a deployable environment (production).`);
} else {
  if (!/^https:\/\/[^/]+$/.test(settings.url ?? "")) {
    problems.push(`environments.${environment}.url must be an https origin without a path.`);
  }
  if (!/^[0-9a-f-]{36}$/.test(settings.d1DatabaseId ?? "")) {
    problems.push(`environments.${environment}.d1DatabaseId must be the database UUID.`);
  }
  if (product.selfHost === true) {
    try {
      checkInstallation(product);
    } catch (error) {
      problems.push(error.message);
    }
  } else if (!/^[a-z0-9-]{1,64}$/.test(settings.aiGateway ?? "")) {
    problems.push(`environments.${environment}.aiGateway must name the AI Gateway for Workers AI.`);
  }
  const others = Object.entries(product.environments).filter(([name]) => name !== environment);
  for (const [name, other] of others) {
    if (other.d1DatabaseId && other.d1DatabaseId === settings.d1DatabaseId) {
      problems.push(`${environment} and ${name} share a D1 database; give each its own.`);
    }
  }
}

if (problems.length) {
  console.error(
    [
      "Deploy blocked:",
      ...problems.map((p) => `  - ${p}`),
      "See docs/database.md and docs/release.md.",
    ].join("\n"),
  );
  process.exit(1);
}

const migrations = readdirSync("drizzle").filter((file) => file.endsWith(".sql")).length;
// Without the friends code, open signup admits nobody (ADR 0172).
const signupSecret = settings.auth?.publicSignupEnabled === true ? " and SIGNUP_INVITE_CODE" : "";
console.log(
  `Preflight ok for ${environment}. Before this deploy: \`npm run db:migrate -- --env ${environment}\` ` +
    `(${migrations} migration file(s) in drizzle/), and the BETTER_AUTH_SECRET${signupSecret} secret(s) must exist. ` +
    // Preflight has no Cloudflare credentials; the gateway's own settings are a manual check.
    (settings.aiGateway
      ? `AI Gateway "${settings.aiGateway}" must keep logs, Logpush, caching and guardrails off.`
      : "Workers AI is off."),
);
