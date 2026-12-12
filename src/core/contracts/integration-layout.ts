import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";

export const integrationId = z.enum(["notion"]);
export const integrationPlacement = z.enum(["navigation", "mailActions", "workTab", "suggestions"]);
export const integrationPlacementsSchema = z.strictObject({
  navigation: z.boolean(),
  mailActions: z.boolean(),
  workTab: z.boolean().default(true),
  suggestions: z.boolean().default(true),
});
/** Version one also reads browser layouts saved before tabs/suggestions existed. */
export const integrationPreferencesSchema = z.strictObject({
  version: z.literal(1),
  notion: integrationPlacementsSchema,
});
/** Saved layouts may still carry the removed Google Calendar app (ADR 0208); reading drops it. */
export const savedIntegrationPreferencesSchema = integrationPreferencesSchema
  .extend({ "google-calendar": integrationPlacementsSchema.optional() })
  .transform(({ "google-calendar": _removed, ...preferences }) => preferences);
export type IntegrationPreferences = z.output<typeof integrationPreferencesSchema>;
export type IntegrationId = z.output<typeof integrationId>;
export type IntegrationPlacement = z.output<typeof integrationPlacement>;
export const defaultIntegrationPreferences = (): IntegrationPreferences =>
  integrationPreferencesSchema.parse({
    version: 1,
    notion: { navigation: true, mailActions: true },
  });
export const MAX_LAYOUT_REVISION = 2_147_483_647;
const revision = z.number().int().min(1).max(MAX_LAYOUT_REVISION);
export const integrationLayoutSchema = z.strictObject({
  revision,
  preferences: integrationPreferencesSchema,
});
export type IntegrationLayout = z.output<typeof integrationLayoutSchema>;
export const saveIntegrationLayoutInput = z.strictObject({
  revision: revision.nullable(),
  preferences: integrationPreferencesSchema,
});
export type SaveIntegrationLayout = z.output<typeof saveIntegrationLayoutInput>;
const scope = z.strictObject({
  organizationId: z.string().min(1).max(64),
  userId: z.string().min(1).max(64),
});
export const getIntegrationLayout = defineEndpoint({
  method: "GET",
  path: "/api/integrations/layout",
  query: scope,
  response: z.object({ layout: integrationLayoutSchema.nullable() }),
});
export const putIntegrationLayout = defineEndpoint({
  method: "PUT",
  path: "/api/integrations/layout",
  query: scope,
  maxRequestBytes: 2048,
  body: saveIntegrationLayoutInput,
  response: z.object({ layout: integrationLayoutSchema }),
});
