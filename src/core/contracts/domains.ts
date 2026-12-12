import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";
export const domainName = z
  .string()
  .trim()
  .toLowerCase()
  .min(4)
  .max(253)
  .regex(
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/,
    "Enter a domain, such as yourname.com.",
  );
export const domainSchema = z.object({
  id: z.string(),
  name: z.string(),
  state: z.string(),
  verificationName: z.string(),
  verificationValue: z.string(),
  nameservers: z.array(z.string()),
  createdAt: z.string(),
});
export const quoteSchema = z.object({
  name: z.string(),
  registrable: z.boolean(),
  registrationAmount: z.number().nullable(),
  renewalAmount: z.number().nullable(),
  currency: z.string(),
  reason: z.string().nullable(),
});
export const registrantSchema = z.object({
  email: z.email(),
  phone: z.string().regex(/^\+[0-9]{1,3}\.[0-9]{4,14}$/, "Use +32.123456789 format."),
  name: z.string().trim().min(3).max(150),
  address: z.string().trim().min(3).max(200),
  city: z.string().trim().min(1).max(100),
  region: z.string().trim().max(100),
  postalCode: z.string().trim().min(1).max(20),
  country: z.string().length(2).toUpperCase(),
});
const params = z.object({ id: z.string().min(1).max(64) });
export const listDomains = defineEndpoint({
  method: "GET",
  path: "/api/domains",
  response: z.object({
    domains: z.array(domainSchema),
    registrarAvailable: z.boolean(),
    purchaseAvailable: z.boolean(),
    defaultDomain: z.string(),
    mailSetupDomains: z.array(domainName).max(1).default([]),
  }),
});
export const connectDomain = defineEndpoint({
  method: "POST",
  path: "/api/domains",
  body: z.object({ name: domainName }),
  response: z.object({ domain: domainSchema }),
  status: 201,
});
export const verifyDomain = defineEndpoint({
  method: "POST",
  path: "/api/domains/:id/verify",
  params,
  body: z.object({}),
  response: z.object({ domain: domainSchema }),
});
export const setupDomain = defineEndpoint({
  method: "POST",
  path: "/api/domains/:id/setup",
  params,
  body: z.object({}),
  response: z.object({ domain: domainSchema }),
});
export const quoteDomain = defineEndpoint({
  method: "POST",
  path: "/api/domains/quote",
  body: z.object({ name: domainName }),
  response: z.object({ quote: quoteSchema }),
});
export const domainCheckout = defineEndpoint({
  method: "POST",
  path: "/api/domains/checkout",
  body: z.object({
    name: domainName,
    registrationAmount: z.number().int().min(50).max(100000),
    registrant: registrantSchema,
    acceptTerms: z.literal(true),
  }),
  response: z.object({ url: z.url(), orderId: z.string() }),
});
export const createMailbox = defineEndpoint({
  method: "POST",
  path: "/api/mailboxes",
  body: z.object({
    domainId: z.string(),
    localPart: z
      .string()
      .trim()
      .toLowerCase()
      .min(1)
      .max(64)
      .regex(/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/),
    name: z.string().trim().min(1).max(100),
  }),
  response: z.object({
    mailbox: z.object({ id: z.string(), address: z.email(), name: z.string() }),
  }),
  status: 201,
});
export type Registrant = z.infer<typeof registrantSchema>;
export type Domain = z.infer<typeof domainSchema>;
export type DomainQuote = z.infer<typeof quoteSchema>;

export const domainOrderSchema = z.object({
  id: z.string(),
  domainId: z.string(),
  amount: z.number(),
  currency: z.string(),
  state: z.string(),
  createdAt: z.string(),
});
export const listDomainOrders = defineEndpoint({
  method: "GET",
  path: "/api/domain-orders",
  response: z.object({ orders: z.array(domainOrderSchema) }),
});
export type DomainOrder = z.infer<typeof domainOrderSchema>;

export const mailSetupSchema = z.object({
  domainId: z.string(),
  mode: z.literal("literal-only"),
  ownershipVerified: z.boolean(),
  senderReady: z.boolean(),
  mxReady: z.boolean(),
  addresses: z.array(z.email()).max(20),
  canAdopt: z.boolean(),
});
export type MailSetup = z.infer<typeof mailSetupSchema>;
export const inspectMailSetup = defineEndpoint({
  method: "GET",
  path: "/api/domains/:id/mail-setup",
  params,
  response: z.object({ inspection: mailSetupSchema }),
});
export const adoptMailSetup = defineEndpoint({
  method: "POST",
  path: "/api/domains/:id/mail-setup/adopt",
  params,
  body: z.object({ addresses: z.array(z.email()).min(1).max(20) }),
  response: z.object({ domain: domainSchema, inspection: mailSetupSchema }),
});

export const refreshDomainOrder = defineEndpoint({
  method: "POST",
  path: "/api/domain-orders/:id/refresh",
  params,
  body: z.object({}),
  response: z.object({ received: z.literal(true) }),
});
