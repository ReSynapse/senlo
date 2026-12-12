import { and, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import {
  catalogEntry,
  missingCatalog,
  NEW_CATEGORY_MIN_MESSAGES,
  NEW_CATEGORY_WINDOW_DAYS,
  type CatalogKey,
} from "../core/category-catalog.ts";
import type { CategorySuggestion } from "../core/contracts/mail.ts";
import type { Database } from "./db/client.ts";
import { category, mail } from "./db/schema/index.ts";
import { addCategory } from "./mail-service.ts";

/** Uncategorised Inbox mail from the window that a catalog key may claim. */
function candidates(orgId: string, now: number) {
  const since = new Date(now - NEW_CATEGORY_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString();
  return and(
    eq(mail.organizationId, orgId),
    isNull(mail.categoryId),
    eq(mail.folder, "inbox"),
    gt(mail.receivedAt, since),
  );
}

async function categoryNames(db: Database, orgId: string) {
  const rows = await db
    .select({ name: category.name })
    .from(category)
    .where(eq(category.organizationId, orgId));
  return rows.map((row) => row.name);
}

/** Catalog categories the workspace lacks that enough recent uncategorised mail fits (ADR 0219). */
export async function listCategorySuggestions(
  db: Database,
  orgId: string,
  now = Date.now(),
): Promise<CategorySuggestion[]> {
  const missing = missingCatalog(await categoryNames(db, orgId));
  if (!missing.length) return [];
  const counts = await db
    .select({ key: mail.suggestedNewCategory, count: sql<number>`count(*)` })
    .from(mail)
    .where(
      and(
        candidates(orgId, now),
        inArray(
          mail.suggestedNewCategory,
          missing.map((entry) => entry.key),
        ),
      ),
    )
    .groupBy(mail.suggestedNewCategory);
  return counts
    .flatMap(({ key, count }) => {
      const entry = missing.find((candidate) => candidate.key === key);
      return entry && count >= NEW_CATEGORY_MIN_MESSAGES
        ? [
            {
              key: entry.key,
              name: entry.name,
              description: entry.description,
              color: entry.color,
              view: entry.view,
              count,
            },
          ]
        : [];
    })
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

/** Adds the catalog category, then files the messages that suggested it there.
 * A message a person categorised meanwhile keeps its category. */
export async function acceptCategorySuggestion(
  db: Database,
  orgId: string,
  key: CatalogKey,
  now = Date.now(),
) {
  const entry = catalogEntry(key)!;
  if (!missingCatalog(await categoryNames(db, orgId)).some((missing) => missing.key === key))
    throw new HTTPException(409, { message: `You already have a ${entry.name} category.` });
  const created = await addCategory(db, orgId, {
    name: entry.name,
    description: entry.description,
    color: entry.color,
    view: entry.view,
  });
  const assigned = await db
    .update(mail)
    .set({
      categoryId: created.id,
      confidence: null,
      classificationModel: null,
      suggestedCategoryId: null,
      suggestedNewCategory: null,
    })
    .where(and(candidates(orgId, now), eq(mail.suggestedNewCategory, key)))
    .returning({ id: mail.id });
  return { category: created, assigned: assigned.length };
}

/** Forgets a suggestion; it comes back only if enough new mail points at it. */
export async function dismissCategorySuggestion(db: Database, orgId: string, key: CatalogKey) {
  await db
    .update(mail)
    .set({ suggestedNewCategory: null })
    .where(and(eq(mail.organizationId, orgId), eq(mail.suggestedNewCategory, key)));
}
