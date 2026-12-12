import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { z } from "zod";

export const cli = fileURLToPath(new URL("./bin/cf", import.meta.resolve("cf/package.json")));

export function cloudflare(...args) {
  try {
    return JSON.parse(
      execFileSync(process.execPath, [cli, ...args], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 60_000,
      }),
    );
  } catch {
    throw new Error(
      "Cloudflare did not confirm " +
        args.slice(0, 2).join(" ") +
        ". Check the dashboard before retrying. Existing resources are left in place.",
    );
  }
}

export function verifyAccount(account, cf = cloudflare) {
  const identity = cf("auth", "whoami");
  if (
    identity.authenticated !== true ||
    identity.tokenValid !== true ||
    identity.accounts?.length !== 1 ||
    identity.accounts[0].id !== account
  )
    throw new Error("Select the single Cloudflare account configured during setup.");
}

// For a fresh installation only. No updates, deletes, DNS changes or automatic
// adoption of existing resources. An ambiguous write requires manual reconciliation.
export function provision(name, account, cf = cloudflare) {
  verifyAccount(account, cf);
  const worker = name + "-production";
  const db = cf("d1", "create", "--name", worker);
  if (!z.uuid().safeParse(db.uuid).success || db.name !== worker)
    throw new Error("Check the new D1 database in Cloudflare before continuing.");
  for (const suffix of ["attachments", "erasure-journal"]) {
    const bucket = name + "-" + suffix + "-production";
    if (cf("r2", "buckets", "create", "--name", bucket).name !== bucket)
      throw new Error("Check the new R2 bucket in Cloudflare before continuing.");
  }
  for (const suffix of ["mail-jobs", "mail-jobs-dlq"]) {
    const queue = name + "-" + suffix + "-production";
    if (cf("queues", "create", "--queue-name", queue).queue_name !== queue)
      throw new Error("Check the new queue in Cloudflare before continuing.");
  }
  return db.uuid;
}
