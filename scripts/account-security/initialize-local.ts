/** Explicit local development bootstrap; never targets a hosted database. */
import { parseArgs } from "node:util";
import { initializeLocalAccountSecurity } from "./local-sql.ts";

const { values } = parseArgs({ options: { state: { type: "string" } } });
const state = values.state ?? process.env.SENLO_LOCAL_STATE_DIR;
if (!state)
  throw new Error(
    "Choose local state explicitly: npm run security:init-local -- --state .cloudflare/state",
  );
await initializeLocalAccountSecurity(state);
process.stdout.write(
  "Local account-security environment initialized. No existing generation was replaced.\n",
);
