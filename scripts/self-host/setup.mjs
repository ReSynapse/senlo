import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { createInterface } from "node:readline/promises";
import { provision } from "./cloudflare.mjs";
import { checkInstallation } from "./config.mjs";

const json = (value) => JSON.stringify(value, null, 2) + "\n";
const read = (file) => JSON.parse(readFileSync(file, "utf8"));

export function configure(answers) {
  const product = read("product.example.json");
  if (existsSync(".self-host") || !isDeepStrictEqual(product, read("product.json")))
    throw new Error("Existing installation left intact. Run setup in a fresh self-hosting copy.");
  const settings = product.environments.production;
  product.name = answers.name;
  product.mailDomain = answers.domain;
  product.workspaceOwnerEmail = answers.owner;
  settings.url = "https://" + answers.host;
  settings.email.from = answers.sender;
  settings.domainServices.accountId = answers.account;
  settings.d1DatabaseId = answers.database;
  settings.auth.turnstile.siteKey = answers.siteKey;
  settings.aiGateway = answers.gateway;
  if (answers.database === "create " + product.name + "-production") {
    checkInstallation(product, { beforeProvision: true });
    settings.d1DatabaseId = provision(product.name, settings.domainServices.accountId);
  }
  checkInstallation(product);

  // Exclusive creation refuses retries over an existing or partially written key set.
  mkdirSync(".self-host", { mode: 0o700 });
  const secret = () => randomBytes(48).toString("base64url");
  const secrets = {
    BETTER_AUTH_SECRET: secret(),
    AUTH_SECURITY_GENERATION: secret(),
    ACCOUNT_FACTOR_KEY: secret(),
    MAIL_OBJECT_KEY: randomBytes(32).toString("base64"),
    TURNSTILE_SECRET_KEY: "",
    CF_REGISTRAR_TOKEN: "",
  };
  const write = (file, value) =>
    writeFileSync(".self-host/" + file, json(value), { flag: "wx", mode: 0o600 });
  write("installation.json", {
    worker: product.name + "-production",
    account: settings.domainServices.accountId,
    database: settings.d1DatabaseId,
    url: settings.url,
  });
  write("secrets.json", secrets);
  write("product.json", product);
  renameSync(".self-host/product.json", "product.json");
}

export async function setup() {
  if (!read("product.json").selfHost)
    throw new Error(
      "This is an operator checkout. Run npm run source:pack and use the exported copy.",
    );
  const input = createInterface({ input: process.stdin, output: process.stdout });
  const ask = async (label, fallback = "") =>
    (await input.question(label + (fallback ? " [" + fallback + "]" : "") + ": ")).trim() ||
    fallback;
  try {
    console.log("New mailbox installation. Enter public settings only.");
    const name = await ask("Resource prefix", "mailbox");
    const domain = (await ask("Mail domain")).toLowerCase();
    configure({
      name,
      domain,
      owner: (await ask("Existing owner address on this domain")).toLowerCase(),
      host: (await ask("Web hostname", "mail." + domain)).toLowerCase(),
      sender: await ask("Verified sender for account email", "noreply@" + domain),
      account: await ask("Cloudflare account ID"),
      siteKey: await ask("Turnstile public site key"),
      gateway: await ask("AI Gateway name (leave empty to disable AI)"),
      database: await ask(
        `Enter an existing D1 UUID, or type "create ${name}-production" to create a database, two private R2 buckets and two queues in this account (charges may apply)`,
      ),
    });
    console.log(
      "Saved product.json. Set the 42-day lifecycle on the erasure journal. Add the two missing values in .self-host/secrets.json and back up both files privately. Run npm run deploy to review the plan.",
    );
  } finally {
    input.close();
  }
}
