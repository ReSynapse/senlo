import { MAX_EMAIL_BYTES } from "../core/contracts/attachments.ts";
import { assertLiveService } from "./recovery-mode.ts";
import type { AppBindings } from "./env.ts";
import { devMailbox } from "./email/senders.ts";

export const MAX_FORWARD_BYTES = MAX_EMAIL_BYTES;
export type ForwardRefusalReason =
  | "transport_unconfigured"
  | "content_too_large"
  | "provider_rate_limit"
  | "provider_daily_limit"
  | "provider_invalid"
  | "provider_sender_unverified"
  | "provider_recipient_blocked"
  | "provider_suppressed";
/** A known refusal proves this provider call did not accept the message. */
export class ForwardRefusal extends Error {
  constructor(
    readonly reason: ForwardRefusalReason,
    readonly retryable = false,
  ) {
    super("The forwarding provider refused this attempt.");
    this.name = "ForwardRefusal";
  }
}
export interface ForwardWireMessage {
  deliveryId: string;
  from: string;
  to: string;
  raw: Uint8Array;
}
export interface ForwardTransport {
  readonly provider: string;
  /** Resolve modules/configuration before any durable 'sending' claim. */
  prepare(): Promise<void>;
  send(message: ForwardWireMessage): Promise<{ messageId: string }>;
}
export type ForwardMessageFactory = (
  from: string,
  to: string,
  raw: ReadableStream<Uint8Array>,
) => EmailMessage;

const MARKER = /^([a-zA-Z0-9-]{1,64}); v1=([A-Za-z0-9_-]{43})$/;
/** Inbound loop checks verify at most this many sender-supplied marker headers. */
const MAX_CHECKED_MARKERS = 8;
type MarkerBindings = Pick<AppBindings, "BETTER_AUTH_SECRET">;
async function markerKey(env: MarkerBindings) {
  if ((env.BETTER_AUTH_SECRET ?? "").length < 32) return null;
  const material = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(env.BETTER_AUTH_SECRET),
    "HKDF",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(32),
      info: new TextEncoder().encode("senlo:forward-loop-marker:v1"),
    },
    material,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign", "verify"],
  );
}
const markerPayload = (organizationId: string, deliveryId: string) =>
  new TextEncoder().encode(`senlo-forwarded:v1:${organizationId}:${deliveryId}`);
function base64url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}
function fromBase64url(value: string) {
  return Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/") + "="), (char) =>
    char.charCodeAt(0),
  );
}
/** `X-Senlo-Forwarded` value: the delivery ID plus an HMAC bound to the sending
 * workspace, derived from the installation secret. A sender cannot forge it, and
 * one workspace's marker cannot suppress another workspace's forwarding. */
export async function forwardLoopMarker(
  env: MarkerBindings,
  delivery: { id: string; organizationId: string },
) {
  if (!/^[a-zA-Z0-9-]{1,64}$/.test(delivery.id)) throw new ForwardRefusal("provider_invalid");
  const key = await markerKey(env);
  if (!key) throw new ForwardRefusal("transport_unconfigured");
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    markerPayload(delivery.organizationId, delivery.id),
  );
  return `${delivery.id}; v1=${base64url(new Uint8Array(signature))}`;
}
/** True only when one of the (first few) marker values was issued by this
 * installation for this workspace. Unsigned or foreign markers are content. */
export async function verifiedForwardLoop(
  env: MarkerBindings,
  organizationId: string,
  values: readonly string[],
) {
  const candidates = values
    .slice(0, MAX_CHECKED_MARKERS)
    .map((value) => MARKER.exec(value.trim()))
    .filter((match) => match !== null);
  if (!candidates.length) return false;
  const key = await markerKey(env);
  if (!key) return false;
  for (const [, deliveryId, signature] of candidates)
    if (
      await crypto.subtle.verify(
        "HMAC",
        key,
        fromBase64url(signature!),
        markerPayload(organizationId, deliveryId!),
      )
    )
      return true;
  return false;
}
export async function forwardWireBytes(
  env: MarkerBindings,
  original: Uint8Array,
  delivery: { id: string; organizationId: string },
) {
  const prefix = new TextEncoder().encode(
    `X-Senlo-Forwarded: ${await forwardLoopMarker(env, delivery)}\r\nX-Auto-Response-Suppress: All\r\n`,
  );
  if (original.length + prefix.length > MAX_FORWARD_BYTES)
    throw new ForwardRefusal("content_too_large");
  const wire = new Uint8Array(prefix.length + original.length);
  wire.set(prefix);
  wire.set(original, prefix.length);
  return wire;
}
function knownRefusal(error: unknown): ForwardRefusal | null {
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : null;
  switch (code) {
    case "E_RATE_LIMIT_EXCEEDED":
      return new ForwardRefusal("provider_rate_limit", true);
    case "E_DAILY_LIMIT_EXCEEDED":
      return new ForwardRefusal("provider_daily_limit", true);
    case "E_SENDER_NOT_VERIFIED":
    case "E_SENDER_DOMAIN_NOT_AVAILABLE":
      return new ForwardRefusal("provider_sender_unverified");
    case "E_RECIPIENT_NOT_ALLOWED":
      return new ForwardRefusal("provider_recipient_blocked");
    case "E_RECIPIENT_SUPPRESSED":
      return new ForwardRefusal("provider_suppressed");
    case "E_CONTENT_TOO_LARGE":
      return new ForwardRefusal("content_too_large");
    case "E_VALIDATION_ERROR":
    case "E_FIELD_MISSING":
    case "E_TOO_MANY_RECIPIENTS":
    case "E_TOO_MANY_ATTACHMENTS":
    case "E_HEADER_NOT_ALLOWED":
    case "E_HEADER_USE_API_FIELD":
    case "E_HEADER_VALUE_INVALID":
    case "E_HEADER_VALUE_TOO_LONG":
    case "E_HEADER_NAME_INVALID":
    case "E_HEADERS_TOO_LARGE":
    case "E_HEADERS_TOO_MANY":
      return new ForwardRefusal("provider_invalid");
    // Delivery/internal/plain exceptions do not prove non-acceptance.
    default:
      return null;
  }
}
function validWire(message: ForwardWireMessage) {
  if (message.raw.length > MAX_FORWARD_BYTES) throw new ForwardRefusal("content_too_large");
  if ([message.from, message.to].some((address) => !address || /[\r\n]/.test(address)))
    throw new ForwardRefusal("provider_invalid");
}
async function digest(bytes: Uint8Array) {
  const hash = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
/** No network traffic for development. Hosted raw MIME keeps the original
 * display headers; the independently owned envelope sender controls routing.
 */
export function createForwardTransport(
  env: AppBindings,
  options: { messageFactory?: ForwardMessageFactory } = {},
): ForwardTransport {
  assertLiveService(env);
  const provider = env.EMAIL_PROVIDER || (env.APP_ENV === "development" ? "dev-mailbox" : "");
  if (provider === "dev-mailbox" && env.APP_ENV === "development") {
    const mailbox = devMailbox(env, env.DB);
    return {
      provider,
      async prepare() {
        assertLiveService(env);
        await mailbox.list();
      },
      async send(message) {
        assertLiveService(env);
        validWire(message);
        const sha256 = await digest(message.raw);
        await mailbox.send({
          to: message.to,
          template: "auto-forward",
          subject: "Automatic forwarding capture",
          text: `Forwarded MIME captured locally.\nDelivery: ${message.deliveryId}\nSHA-256: ${sha256}\nSize: ${message.raw.length} bytes.`,
          html: "<p>Forwarded MIME captured locally. Download the owned delivery source to inspect it.</p>",
        });
        return { messageId: `dev-forward-${message.deliveryId}` };
      },
    };
  }
  if (provider !== "cloudflare" || !env.EMAIL)
    return {
      provider: provider || "none",
      async prepare() {
        assertLiveService(env);
        throw new ForwardRefusal("transport_unconfigured");
      },
      async send() {
        assertLiveService(env);
        throw new ForwardRefusal("transport_unconfigured");
      },
    };
  const binding = env.EMAIL;
  let factory = options.messageFactory;
  return {
    provider,
    async prepare() {
      assertLiveService(env);
      if (!factory) {
        const { EmailMessage } = await import("cloudflare:email");
        factory = (from, to, raw) => new EmailMessage(from, to, raw);
      }
    },
    async send(message) {
      assertLiveService(env);
      validWire(message);
      if (!factory) throw new ForwardRefusal("transport_unconfigured");
      const raw = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(message.raw);
          controller.close();
        },
      });
      const envelope = factory(message.from, message.to, raw);
      try {
        const receipt = await binding.send(envelope);
        if (
          !receipt ||
          typeof receipt.messageId !== "string" ||
          !receipt.messageId ||
          receipt.messageId.length > 998
        )
          throw new Error("Forwarding acceptance receipt is unavailable.");
        return { messageId: receipt.messageId };
      } catch (error) {
        const refusal = knownRefusal(error);
        if (refusal) throw refusal;
        throw error;
      }
    },
  };
}
