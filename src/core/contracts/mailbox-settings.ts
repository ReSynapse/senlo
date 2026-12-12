import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";
import { SERVICE_POLICY } from "./service-policy.ts";

/** Signature and automatic reply of one mailbox (ADRs 0231, 0232). */
export const SIGNATURE_MAX_LENGTH = 2000;
export const AUTO_REPLY_SUBJECT_MAX_LENGTH = 200;
export const AUTO_REPLY_BODY_MAX_LENGTH = 5000;
/** A sender gets one automatic reply per mailbox in this many days. */
export const AUTO_REPLY_WINDOW_DAYS = SERVICE_POLICY.autoReplyWindowDays;
/** Automatic replies one workspace may send in a rolling 24 hours, across all its
 * addresses. Public accounts send 50 messages a day; this leaves people 40. */
export const AUTO_REPLY_DAILY_LIMIT = 10;

// Line breaks and tabs are text; every other control character is refused.
// oxlint-disable-next-line no-control-regex -- the pattern exists to find control characters.
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const prose = (max: number, label: string) =>
  z
    .string()
    .max(max, `${label} can be at most ${max} characters.`)
    .refine((value) => !CONTROL.test(value), `${label} contains characters that cannot be sent.`)
    .transform((value) =>
      value
        .replace(/\r\n?/g, "\n")
        .replace(/[ \t]+$/gm, "")
        .trim(),
    );

export const signatureText = prose(SIGNATURE_MAX_LENGTH, "The signature");
export const signatureLogoUrl = z
  .url({ protocol: /^https$/ })
  .refine((value) => value.length <= 2048, "Use an HTTPS image URL up to 2,048 characters.")
  .refine((value) => {
    try {
      const url = new URL(value);
      return !url.username && !url.password;
    } catch {
      return false;
    }
  }, "Use an image URL without sign-in details.");
export const signatureInput = z
  .strictObject({
    signature: signatureText,
    signatureLogoUrl: signatureLogoUrl.nullable().optional(),
  })
  .refine((value) => !value.signatureLogoUrl || Boolean(value.signature), {
    path: ["signatureLogoUrl"],
    message: "Add signature text to go with the logo.",
  });
export type SignatureInput = z.output<typeof signatureInput>;

/** A subject is a header: one line. */
const subject = z
  .string()
  .trim()
  .max(
    AUTO_REPLY_SUBJECT_MAX_LENGTH,
    `The subject can be at most ${AUTO_REPLY_SUBJECT_MAX_LENGTH} characters.`,
  )
  // oxlint-disable-next-line no-control-regex -- the pattern exists to find control characters.
  .refine((value) => !/[\u0000-\u001f\u007f]/.test(value), "Keep the subject on one line.");
const instant = z.number().int().positive().max(8_640_000_000_000_000);

export const autoReplyInput = z
  .strictObject({
    /** The revision that was reviewed; a newer save elsewhere refuses this one. */
    revision: z.number().int().min(0),
    enabled: z.boolean(),
    /** Empty sends "Auto: " followed by the subject of the message answered. */
    subject,
    body: prose(AUTO_REPLY_BODY_MAX_LENGTH, "The reply"),
    /** First instant the reply is sent; null starts now. */
    startsAt: instant.nullable(),
    /** First instant it is no longer sent; null never ends. */
    endsAt: instant.nullable(),
    /** IANA zone the dates were picked in. */
    timezone: z
      .string()
      .max(64)
      .regex(/^[A-Za-z0-9_+\-/]*$/, "Choose a valid time zone."),
  })
  .refine((value) => !value.enabled || value.body.length > 0, {
    message: "Write the reply before turning it on.",
    path: ["body"],
  })
  .refine(
    (value) => value.startsAt === null || value.endsAt === null || value.endsAt > value.startsAt,
    {
      message: "The last day must be on or after the first day.",
      path: ["endsAt"],
    },
  );
export type AutoReplyInput = z.output<typeof autoReplyInput>;

export const autoReplySchema = z.object({
  revision: z.number().int(),
  enabled: z.boolean(),
  subject: z.string(),
  body: z.string(),
  startsAt: z.number().int().nullable(),
  endsAt: z.number().int().nullable(),
  timezone: z.string(),
  /** Turned on and inside its dates right now. */
  active: z.boolean(),
});
export const mailboxSettingsSchema = z.object({
  mailboxId: z.string(),
  address: z.string(),
  name: z.string(),
  /** The caller's own address in this workspace. */
  yours: z.boolean(),
  /** The mailbox's own person, or a workspace owner or admin. */
  canEdit: z.boolean(),
  signature: z.string(),
  signatureLogoUrl: signatureLogoUrl.nullable().optional(),
  autoReply: autoReplySchema,
});
export type MailboxSettings = z.output<typeof mailboxSettingsSchema>;

const params = z.object({ id: z.string().min(1).max(64) });
export const listMailboxSettings = defineEndpoint({
  method: "GET",
  path: "/api/mailbox-settings",
  response: z.object({
    mailboxes: z.array(mailboxSettingsSchema),
    preferredMailboxId: z.string().optional(),
  }),
});
export const updateSignature = defineEndpoint({
  method: "PUT",
  path: "/api/mailbox-settings/:id/signature",
  params,
  body: signatureInput,
  response: z.object({ settings: mailboxSettingsSchema }),
});
export const updateAutoReply = defineEndpoint({
  method: "PUT",
  path: "/api/mailbox-settings/:id/auto-reply",
  params,
  body: autoReplyInput,
  response: z.object({ settings: mailboxSettingsSchema }),
});

/** Whether a turned-on reply is inside its dates at `now`. */
export function autoReplyActive(
  setting: { enabled: boolean; body: string; startsAt: number | null; endsAt: number | null },
  now: number,
) {
  return (
    setting.enabled &&
    setting.body.trim().length > 0 &&
    (setting.startsAt === null || now >= setting.startsAt) &&
    (setting.endsAt === null || now < setting.endsAt)
  );
}

/** The text a signature adds under a message: the conventional "-- " line, then the signature. */
export const SIGNATURE_SEPARATOR = "\n\n-- \n";
export function signatureBlock(signature: string | null | undefined) {
  const text = (signature ?? "").trim();
  return text ? SIGNATURE_SEPARATOR + text : "";
}

export function signatureTail(text: string) {
  const start = text.lastIndexOf(SIGNATURE_SEPARATOR);
  return start >= 0 && text.slice(start + SIGNATURE_SEPARATOR.length).trim()
    ? text.slice(start)
    : "";
}
