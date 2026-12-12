import { assertLiveService } from "./recovery-mode.ts";
import PostalMime from "postal-mime";
import { and, eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { createDb } from "./db/client.ts";
import { mail } from "./db/schema/index.ts";
import type { AppBindings } from "./env.ts";
import { ownedMail } from "./mail-service.ts";
import { ownedOriginal, originalBytes } from "./mail-transfer.ts";

type MailRow = typeof mail.$inferSelect;
import { extractMailHeaders } from "../core/mail-source-headers.ts";
export { extractMailHeaders } from "../core/mail-source-headers.ts";

/** Hydrate legacy rows only while still unknown; never overwrite an edited
 * draft's authoritative current recipients with its older preserved MIME.
 * Optional reads stay readable on storage loss. Reply preparation requests
 * required headers and receives a controlled error instead of a guessed reply.
 */
export async function hydrateMailHeaders(
  env: AppBindings,
  input: MailRow,
  options: { required?: boolean; persist?: boolean } = {},
): Promise<MailRow> {
  assertLiveService(env);
  const db = createDb(env.DB),
    current = await ownedMail(db, input.organizationId, input.id);
  if (current.headersKnown || !current.hasOriginal) return current;
  try {
    const original = await ownedOriginal(env, current.organizationId, current.id);
    if (original.mailboxId !== current.mailboxId)
      throw new Error("Original mailbox is inconsistent.");
    const bytes = await originalBytes(env, original);
    const parsed = await new PostalMime({
      maxNestingDepth: 256,
      maxHeadersSize: 2 * 1024 * 1024,
      forceRfc822Attachments: true,
    }).parse(bytes);
    const headers = extractMailHeaders(parsed);
    if (!headers.headersKnown) throw new Error("Source headers cannot be safely normalized.");
    assertLiveService(env);
    if (options.persist === false) return { ...current, ...headers };
    await db
      .update(mail)
      .set(headers)
      .where(
        and(
          eq(mail.id, current.id),
          eq(mail.organizationId, current.organizationId),
          eq(mail.mailboxId, current.mailboxId),
          eq(mail.headersKnown, false),
          eq(mail.hasOriginal, true),
          eq(mail.to, current.to),
          eq(mail.cc, current.cc),
          eq(mail.bcc, current.bcc),
        ),
      );
    const refreshed = await ownedMail(db, current.organizationId, current.id);
    if (options.required && !refreshed.headersKnown && refreshed.hasOriginal)
      throw new Error("Source changed during header recovery.");
    return refreshed;
  } catch {
    assertLiveService(env);
    if (options.required)
      throw new HTTPException(503, {
        message:
          "Original message headers could not be verified. Restore the preserved source before replying.",
      });
    return ownedMail(db, current.organizationId, current.id);
  }
}
