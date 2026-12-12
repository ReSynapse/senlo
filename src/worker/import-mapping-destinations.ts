/** Owned current definitions. Selection freezes bytes locally; these reads do
 * not establish future ownership/definition equality at publication time. */
import { and, asc, eq, gt } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import {
  importMappingDestination,
  importMappingDestinationId,
  encodeImportMappingDestinationCursor,
  decodeImportMappingDestinationCursor,
  IMPORT_MAPPING_DESTINATION_LIMITS,
} from "../core/contracts/import-mapping-destinations.ts";
import { createDb } from "./db/client.ts";
import { category } from "./db/schema/index.ts";
import type { AppBindings } from "./env.ts";
import { assertLiveService } from "./recovery-mode.ts";
const owner = z.string().min(1).max(512);
const fields = {
  id: category.id,
  name: category.name,
  description: category.description,
  color: category.color,
};
export async function listImportMappingDestinations(
  env: AppBindings,
  organizationId: string,
  after: string | null = null,
) {
  assertLiveService(env);
  const org = owner.parse(organizationId);
  let id: string | undefined;
  try {
    id = after === null ? undefined : decodeImportMappingDestinationCursor(after);
  } catch {
    throw new HTTPException(422, { message: "Invalid category continuation." });
  }
  const rows = await createDb(env.DB)
    .select(fields)
    .from(category)
    .where(
      and(eq(category.organizationId, org), id === undefined ? undefined : gt(category.id, id)),
    )
    .orderBy(asc(category.id))
    .limit(IMPORT_MAPPING_DESTINATION_LIMITS.page + 1);
  assertLiveService(env);
  const destinations = rows
    .slice(0, IMPORT_MAPPING_DESTINATION_LIMITS.page)
    .map((row) => importMappingDestination.parse(row));
  return {
    organizationId: org,
    destinations,
    nextCursor:
      rows.length > IMPORT_MAPPING_DESTINATION_LIMITS.page
        ? encodeImportMappingDestinationCursor(destinations.at(-1)!.id)
        : null,
  };
}
export async function getImportMappingDestination(
  env: AppBindings,
  organizationId: string,
  id: string,
) {
  assertLiveService(env);
  const org = owner.parse(organizationId),
    selected = importMappingDestinationId.parse(id);
  const [row] = await createDb(env.DB)
    .select(fields)
    .from(category)
    .where(and(eq(category.organizationId, org), eq(category.id, selected)))
    .limit(1);
  assertLiveService(env);
  if (!row) throw new HTTPException(404, { message: "Category not found." });
  return { organizationId: org, destination: importMappingDestination.parse(row) };
}
