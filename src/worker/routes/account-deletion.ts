import type { Hono, MiddlewareHandler } from "hono";
import type { AppEnv } from "../env.ts";
import { handle } from "./handle.ts";
import * as contract from "../../core/contracts/account-deletion.ts";
import { deleteAccount, readAccountDeletion } from "../account-deletion.ts";
import { createSecurityScope } from "../account-security-guard.ts";
import { rateLimit, requireAccountSession } from "../middleware/session.ts";

/** Account deletion always needs an exact, fresh MFA proof for this body, even
 * though its path is outside the shared sensitive-route patterns. */
const exactProof: MiddlewareHandler<AppEnv> = async (c, next) => {
  c.var.setSecurityWriteScope(await createSecurityScope(c, undefined, true));
  await next();
};

export function accountDeletionRoutes(app: Hono<AppEnv>) {
  handle(app, contract.getAccountDeletion, requireAccountSession, (c) => readAccountDeletion(c));
  handle(
    app,
    contract.deleteAccount,
    rateLimit((env) => env.AUTH_RATE_LIMITER, "auth"),
    requireAccountSession,
    exactProof,
    (c, { body }) => deleteAccount(c, body.confirmation),
  );
}
