import { assertLiveService } from "../recovery-mode.ts";
import type { AppBindings } from "../env.ts";
import { cloudflareSender, devMailbox, resendSender, unconfiguredSender } from "./senders.ts";
import type { EmailSender } from "./types.ts";

export type { EmailSender, OutgoingEmail } from "./types.ts";

/**
 * System mail (verification, reset, reminders) comes from the product by name,
 * e.g. "ReSynapse Mail <noreply@…>". A bare address in EMAIL_FROM gains the
 * display name; one that already carries a name, or a name with characters
 * that would need quoting, is used as configured. User mail sets its own from.
 */
export function systemFrom(
  env: Pick<AppBindings, "PRODUCT_DISPLAY_NAME">,
  address: string,
): string | EmailAddress {
  const name = env.PRODUCT_DISPLAY_NAME?.trim();
  if (!name || address.includes("<") || !/^[\p{L}\p{N} -]+$/u.test(name)) return address;
  return { name, email: address };
}

/**
 * Picks the sender for this environment. Development writes to the local dev
 * mailbox unless EMAIL_PROVIDER says otherwise; hosted environments must name
 * a provider and its credentials, or every send fails (and is logged).
 */
export function createEmailSender(env: AppBindings): EmailSender {
  assertLiveService(env);
  const provider = env.EMAIL_PROVIDER || (env.APP_ENV === "development" ? "dev-mailbox" : "");
  switch (provider) {
    case "dev-mailbox":
      if (env.APP_ENV !== "development") return unconfiguredSender(env);
      return devMailbox(env, env.DB);
    case "cloudflare":
      return env.EMAIL && env.EMAIL_FROM
        ? cloudflareSender(env, env.EMAIL, systemFrom(env, env.EMAIL_FROM))
        : unconfiguredSender(env);
    case "resend": {
      if (!env.RESEND_API_KEY || !env.EMAIL_FROM) return unconfiguredSender(env);
      const from = systemFrom(env, env.EMAIL_FROM);
      return resendSender(
        env,
        env.RESEND_API_KEY,
        typeof from === "string" ? from : `${from.name} <${from.email}>`,
      );
    }
    default:
      return unconfiguredSender(env);
  }
}
