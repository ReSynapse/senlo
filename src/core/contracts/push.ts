import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";

/** Browsers and installed web apps one account may keep subscribed (ADR 0223).
 * One more replaces the subscription that has gone longest without a delivery. */
export const PUSH_SUBSCRIPTION_LIMIT = 10;

/** Whether this environment sends notifications, and the key a browser subscribes with. */
export const pushStatusSchema = z.strictObject({
  available: z.boolean(),
  /** VAPID public key (base64url); null while notifications are unavailable. */
  publicKey: z.string().nullable(),
});
export type PushStatus = z.output<typeof pushStatusSchema>;

export const getPushStatus = defineEndpoint({
  method: "GET",
  path: "/api/push",
  response: pushStatusSchema,
});

const base64Url = (min: number, max: number) =>
  z
    .string()
    .min(min)
    .max(max)
    .regex(/^[A-Za-z0-9_-]+$/);

/** What a browser's `PushSubscription` holds. The server refuses an endpoint
 * that is not one of the known push services. */
export const pushSubscriptionInput = z.strictObject({
  endpoint: z.url().max(2048),
  /** The browser's P-256 public key: 65 bytes, base64url. */
  p256dh: base64Url(87, 88),
  /** The browser's authentication secret: 16 bytes, base64url. */
  auth: base64Url(22, 24),
});
export type PushSubscriptionInput = z.output<typeof pushSubscriptionInput>;

/** No endpoint and no keys: they stay between the browser and the server. */
export const pushSubscriptionSchema = z.strictObject({
  id: z.string(),
  createdAt: z.number().int(),
  lastSuccessAt: z.number().int().nullable(),
});
export type PushSubscriptionRecord = z.output<typeof pushSubscriptionSchema>;

/** Turns notifications on for the browser that holds this subscription. Repeating it is safe. */
export const putPushSubscription = defineEndpoint({
  method: "PUT",
  path: "/api/push/subscription",
  body: pushSubscriptionInput,
  response: z.strictObject({ subscription: pushSubscriptionSchema }),
  maxRequestBytes: 8192,
});

/** Whether the caller's account holds this browser's subscription. */
export const findPushSubscription = defineEndpoint({
  method: "POST",
  path: "/api/push/subscription/lookup",
  body: z.strictObject({ endpoint: z.url().max(2048) }),
  response: z.strictObject({ subscription: pushSubscriptionSchema.nullable() }),
  maxRequestBytes: 8192,
});

export const deletePushSubscription = defineEndpoint({
  method: "DELETE",
  path: "/api/push/subscription/:id",
  params: z.object({ id: z.string().min(1).max(64) }),
  response: z.strictObject({ deleted: z.literal(true) }),
});

/** What the service worker receives, decrypted: enough for a lock-screen
 * notification and the message to open. Never message text. */
export const pushPayloadSchema = z.strictObject({
  v: z.literal(1),
  /** Sender name, or the address when the message carries no name. */
  title: z.string().max(120),
  /** Subject. */
  body: z.string().max(200),
  /** Same-origin app link that opens the message. */
  url: z.string().max(512),
  /** The message id; a repeat replaces the notification instead of adding one. */
  tag: z.string().max(64),
});
export type PushPayload = z.output<typeof pushPayloadSchema>;

/** Development only: what the captured sender recorded for the caller instead of sending. */
export const listDevPushes = defineEndpoint({
  method: "GET",
  path: "/api/dev/push",
  response: z.strictObject({
    notifications: z.array(
      z.strictObject({
        subscriptionId: z.string(),
        payload: pushPayloadSchema,
        ttl: z.number().int(),
        urgency: z.string(),
        topic: z.string(),
        createdAt: z.number().int(),
      }),
    ),
  }),
});
