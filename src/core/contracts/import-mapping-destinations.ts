/** Current category choices, never a definition snapshot or publication proof. */
import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";
import { importMappingCategoryDefinition } from "./import-mapping.ts";

function wellFormed(value: string) {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
    } else if (code >= 0xdc00 && code <= 0xdfff) return false;
  }
  return true;
}
export const importMappingDestinationId = z
  .string()
  .min(1)
  .max(64)
  .refine(wellFormed, "Use an exact valid category identifier.");
export const importMappingDestination = importMappingCategoryDefinition
  .extend({ id: importMappingDestinationId })
  .strip();
export type ImportMappingDestination = z.output<typeof importMappingDestination>;
const cursor = z
  .object({
    format: z.literal("senlo-import-mapping-destination-cursor-v1"),
    id: importMappingDestinationId,
  })
  .strict();
export const IMPORT_MAPPING_DESTINATION_LIMITS = Object.freeze({ page: 20, cursorUnits: 512 });
export function encodeImportMappingDestinationCursor(id: string) {
  return JSON.stringify(cursor.parse({ format: "senlo-import-mapping-destination-cursor-v1", id }));
}
export function decodeImportMappingDestinationCursor(value: string) {
  if (
    typeof value !== "string" ||
    !value.length ||
    value.length > IMPORT_MAPPING_DESTINATION_LIMITS.cursorUnits
  )
    throw Error("Invalid category continuation.");
  const parsed = cursor.parse(JSON.parse(value));
  if (encodeImportMappingDestinationCursor(parsed.id) !== value)
    throw Error("Invalid category continuation.");
  return parsed.id;
}
const continuation = z
  .string()
  .min(1)
  .max(IMPORT_MAPPING_DESTINATION_LIMITS.cursorUnits)
  .refine((value) => {
    try {
      decodeImportMappingDestinationCursor(value);
      return true;
    } catch {
      return false;
    }
  }, "Use the exact category continuation returned by the server.");
const organizationId = z.string().min(1).max(512);
export const listImportMappingDestinations = defineEndpoint({
  method: "GET",
  path: "/api/import-mapping/destinations",
  query: z.object({ after: continuation.optional() }).strict(),
  response: z.object({
    organizationId,
    destinations: z.array(importMappingDestination).max(20),
    nextCursor: continuation.nullable(),
  }),
});
export const getImportMappingDestination = defineEndpoint({
  method: "GET",
  path: "/api/import-mapping/destinations/:id",
  params: z.object({ id: importMappingDestinationId }).strict(),
  response: z.object({ organizationId, destination: importMappingDestination }),
});
/** SQLite's default BINARY TEXT order is UTF-8 byte order, not JS UTF-16 order. */
export function compareImportMappingDestinationIds(left: string, right: string) {
  const a = new TextEncoder().encode(importMappingDestinationId.parse(left)),
    b = new TextEncoder().encode(importMappingDestinationId.parse(right));
  for (let i = 0; i < Math.min(a.length, b.length); i++)
    if (a[i] !== b[i]) return a[i]! < b[i]! ? -1 : 1;
  return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
}
