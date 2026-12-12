import { domainName } from "../core/contracts/domains.ts";
import type { AppBindings } from "./env.ts";
import { termsVersion } from "./terms.ts";
import { humanCheckSettings } from "./human-check.ts";

/** Platform mailbox authority is separate from private customer-domain claims. */
export function publicMailDomain(env: AppBindings): string | undefined {
  const name = env.PUBLIC_MAIL_DOMAIN?.trim().toLowerCase();
  if (!name) return undefined;
  if (
    !domainName.safeParse(name).success ||
    name === env.MAIL_DOMAIN?.toLowerCase() ||
    name === env.WORKSPACE_OWNER_EMAIL?.split("@")[1]?.toLowerCase()
  )
    throw new Error("Configure a separate valid public mailbox domain.");
  return name;
}
export function publicSignupEnabled(env: AppBindings) {
  if (env.PUBLIC_SIGNUP_ENABLED !== "true") return false;
  if (!publicMailDomain(env)) throw new Error("Public signup requires a public mailbox domain.");
  // Suspending a stranger relies on terms they accepted (ADR 0153).
  if (!termsVersion(env)) throw new Error("Public signup requires a published terms version.");
  // Hosted strangers' signups would otherwise spend the platform domain's reputation (ADR 0155).
  if (env.APP_ENV !== "development" && !humanCheckSettings(env))
    throw new Error("Public signup requires Turnstile (TURNSTILE_SITE_KEY).");
  return true;
}
export function isPlatformDomain(env: AppBindings, name: string) {
  const platform = publicMailDomain(env);
  return Boolean(platform && (name === platform || name.endsWith(`.${platform}`)));
}
/** Retain compatibility for installations predating the private-business setup. */
export function routingPublicDomain(env: AppBindings) {
  return (
    publicMailDomain(env) ??
    (env.WORKSPACE_OWNER_EMAIL ? undefined : env.MAIL_DOMAIN || "example.org")
  );
}

/** Role names on the platform domain that reach the operator: RFC 2142 `abuse`
 * and `postmaster` (ADR 0156) and the published `support` contact (ADR 0169).
 * All stay reserved for customers (`isReservedAlias`). */
export const OPERATOR_ROLE_NAMES: readonly string[] = ["abuse", "postmaster", "support"];

/** For an exact `abuse@`/`postmaster@`/`support@` on the configured platform domain, the
 * operator mailbox that receives it; `null` when the operator mailbox is unset.
 * Any other recipient returns `undefined` and keeps ordinary routing. Subdomains,
 * plus-addresses and the legacy routing fallback are not role addresses. */
export function operatorRoleTarget(env: AppBindings, address: string) {
  const platform = publicMailDomain(env);
  const at = address.lastIndexOf("@");
  if (!platform || address.slice(at + 1) !== platform) return undefined;
  if (!OPERATOR_ROLE_NAMES.includes(address.slice(0, at))) return undefined;
  const target = env.OPERATOR_MAILBOX?.trim().toLowerCase();
  if (!target) return null;
  const targetAt = target.lastIndexOf("@");
  const targetDomain = target.slice(targetAt + 1);
  if (
    targetAt < 1 ||
    !/^[a-z0-9!#$%&'*+/=?^_`{|}~.-]+$/.test(target.slice(0, targetAt)) ||
    !domainName.safeParse(targetDomain).success ||
    (targetDomain === platform && OPERATOR_ROLE_NAMES.includes(target.slice(0, targetAt)))
  )
    throw new Error("Configure the operator mailbox as one existing mailbox address.");
  return target;
}
