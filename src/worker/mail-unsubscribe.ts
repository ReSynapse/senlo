import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { endpointUrlProblem } from "../core/automation-endpoint.ts";
import { mailUnsubscribeSchema, ONE_CLICK_BODY } from "../core/mail-unsubscribe.ts";
import { ownEndpointDomains } from "./automation-calls.ts";
import type { AppEnv } from "./env.ts";
import { ownedMail } from "./mail-service.ts";
import { OutboundError, outboundFetch } from "./outbound.ts";

/** Each request waits this long for the sender's answer. */
const UNSUBSCRIBE_TIMEOUT_MS = 10_000;

/**
 * RFC 8058 one-click unsubscribe for one owned message: a single POST of
 * `List-Unsubscribe=One-Click` to the HTTPS address stored on arrival. The
 * request carries no cookies, credentials or context, and follows no
 * redirect. The address can hold a personal token, so it is never logged;
 * only the answer's status is recorded.
 */
export async function oneClickUnsubscribe(c: Context<AppEnv>, id: string) {
  const message = await ownedMail(c.var.db, c.var.membership.organizationId, id);
  const offer = mailUnsubscribeSchema
    .nullable()
    .catch(null)
    .parse(message.unsubscribe ?? null);
  if (!offer?.oneClick || !offer.url)
    throw new HTTPException(409, { message: "This sender doesn’t offer one-click unsubscribe." });
  // Sample mail has no real sender behind it; there is nobody to ask.
  if (message.isDemo) {
    c.var.event.set({ unsubscribe: "sample" });
    return { unsubscribed: true as const };
  }
  if (endpointUrlProblem(offer.url, ownEndpointDomains(c.env)))
    throw new HTTPException(409, {
      message: "This sender’s unsubscribe address can’t be used.",
    });
  let response: Response;
  try {
    response = await outboundFetch("mail.unsubscribe", offer.url, {
      method: "POST",
      redirect: "manual",
      // A Worker's fetch has no cookie jar; only these headers are sent.
      timeoutMs: UNSUBSCRIBE_TIMEOUT_MS,
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": "ReSynapse-Mail-Unsubscribe/1",
      },
      body: ONE_CLICK_BODY,
    });
  } catch (error) {
    if (!(error instanceof OutboundError)) throw error;
    c.var.event.set({ unsubscribe: "unreachable" });
    throw new HTTPException(502, {
      message: "The sender didn’t answer. Try again later.",
    });
  }
  // The answer's body is never read.
  await response.body?.cancel().catch(() => {});
  c.var.event.set({ unsubscribe: "sent", unsubscribeStatus: response.status });
  // A redirect after the POST is the sender's "done" page, which is not followed.
  if (response.status >= 400)
    throw new HTTPException(502, {
      message: "The sender refused the request. Try again later.",
    });
  return { unsubscribed: true as const };
}
