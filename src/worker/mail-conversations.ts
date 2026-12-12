import { and, desc, eq, inArray, or, sql, type SQLWrapper } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { conversationAudience } from "../core/mail-conversations.ts";
import { parseRfcMessageIds } from "../core/mail-recipients.ts";
import type { Conversation } from "../core/contracts/mail-conversations.ts";
import type { Database } from "./db/client.ts";
import { mail, mailbox } from "./db/schema/index.ts";

const metadata = {
  id: mail.id,
  mailboxId: mail.mailboxId,
  from: mail.from,
  to: mail.to,
  cc: mail.cc,
  headerTo: mail.headerTo,
  envelopeTo: mail.envelopeTo,
  headersKnown: mail.headersKnown,
  isDemo: mail.isDemo,
  rfcMessageId: mail.rfcMessageId,
  inReplyTo: mail.inReplyTo,
  references: mail.references,
  replyToId: mail.replyToId,
  receivedAt: mail.receivedAt,
  folder: mail.folder,
};
type Header = Pick<typeof mail.$inferSelect, keyof typeof metadata>;
type Resolved = {
  conversation: Conversation;
  root: { kind: "rfc" | "local"; value: string };
};
const MAX_FAMILY = 1000;

/** `column IN (…)` with one bound JSON array, so long lists stay under D1's
 * 100-parameter limit and still use the column's index. */
const jsonIn = (column: SQLWrapper, values: string[]) =>
  sql`${column} IN (SELECT value FROM json_each(${JSON.stringify(values)}))`;

/** A row's parent Message-ID as `lookup` picks it; the `mail_rfc_child`
 * index is on this exact expression. */
const rfcParent = (alias: string) =>
  sql.raw(
    `(CASE WHEN ${alias}."in_reply_to" ->> '$[#-1]' IS NULL THEN ${alias}."references" ->> '$[#-1]' ELSE ${alias}."in_reply_to" ->> '$[#-1]' END)`,
  );

class ConversationReader {
  private rows = new Map<string, Header>();
  private resolved = new Map<string, Resolved>();
  private parents = new Map<string, Header | null>();
  private addresses = new Map<string, string>();
  private ambiguousIds = new Set<string>();
  private ambiguousParents = new Set<string>();
  private remainingReads = 32;
  constructor(
    private db: Database,
    private orgId: string,
  ) {}

  async prime(rows: Header[]) {
    for (const row of rows) this.rows.set(row.id, row);
    const boxes = [...new Set(rows.map((row) => row.mailboxId))];
    if (!boxes.length) return;
    const unknown = boxes.filter((box) => !this.addresses.has(box));
    const ids = [
      ...new Set(rows.map((row) => row.rfcMessageId).filter((id): id is string => Boolean(id))),
    ];
    // One round trip: owned mailbox addresses and every duplicated Message-ID.
    const [owned, duplicates] = await this.db.batch([
      this.db
        .select({ id: mailbox.id, address: mailbox.address })
        .from(mailbox)
        .where(and(eq(mailbox.organizationId, this.orgId), jsonIn(mailbox.id, unknown))),
      this.db
        .select({ mailboxId: mail.mailboxId, rfcMessageId: mail.rfcMessageId })
        .from(mail)
        .where(
          and(
            eq(mail.organizationId, this.orgId),
            jsonIn(mail.mailboxId, boxes),
            jsonIn(mail.rfcMessageId, ids),
          ),
        )
        .groupBy(mail.mailboxId, mail.rfcMessageId)
        .having(sql`count(*) > 1`),
    ]);
    for (const box of owned) this.addresses.set(box.id, box.address);
    for (const row of duplicates) this.ambiguousIds.add(`${row.mailboxId}:${row.rfcMessageId}`);
  }

  /** The parent lookup a row needs, or null when it has none or it is known. */
  private lookup(row: Header) {
    const rfc =
      parseRfcMessageIds(row.inReplyTo).at(-1) ?? parseRfcMessageIds(row.references).at(-1);
    if (!row.replyToId && !rfc) return null;
    const key =
      row.mailboxId + ":" + (row.replyToId ? "id:" + row.replyToId : "rfc:" + (rfc || ""));
    return { key, rfc };
  }

  /** Reads the parents of `rows` level by level, one round trip per level,
   * so `resolve` rarely needs a single-row read. A level reads parents by
   * primary key and by (workspace, mailbox, Message-ID), at most two per
   * Message-ID: two matches make that parent ambiguous, as in `parent`. */
  async prefetch(rows: Header[]) {
    let frontier = rows;
    for (let level = 0; level < 16 && frontier.length; level++) {
      const byId = new Map<string, Header[]>(),
        byRfc = new Map<string, string>();
      for (const row of frontier) {
        const lookup = this.lookup(row);
        if (!lookup || this.parents.has(lookup.key) || this.ambiguousParents.has(lookup.key))
          continue;
        if (row.replyToId) {
          if (this.rows.has(row.replyToId)) continue;
          byId.set(row.replyToId, [...(byId.get(row.replyToId) ?? []), row]);
        } else byRfc.set(lookup.key, lookup.rfc!);
      }
      if (!byId.size && !byRfc.size) break;
      const boxes = [...new Set([...byRfc.keys()].map((key) => key.slice(0, key.indexOf(":"))))];
      const rfcs = [...new Set(byRfc.values())];
      const [direct, referenced] = await this.db.batch([
        this.db
          .select(metadata)
          .from(mail)
          .where(
            and(sql`+${mail.organizationId} = ${this.orgId}`, jsonIn(mail.id, [...byId.keys()])),
          ),
        this.db
          .select(metadata)
          .from(mail)
          .where(
            and(
              sql`+${mail.organizationId} = ${this.orgId}`,
              sql`${mail.id} IN (SELECT id FROM (SELECT id, row_number() OVER (PARTITION BY mailbox_id, rfc_message_id ORDER BY id) AS n
                FROM mail WHERE organization_id = ${this.orgId}
                  AND mailbox_id IN (SELECT value FROM json_each(${JSON.stringify(boxes)}))
                  AND rfc_message_id IN (SELECT value FROM json_each(${JSON.stringify(rfcs)}))) WHERE n <= 2)`,
            ),
          ),
      ]);
      const next: Header[] = [];
      const found = new Map(direct.map((row) => [row.id, row]));
      for (const [parentId, children] of byId) {
        const parent = found.get(parentId);
        for (const child of children) {
          const match = parent && parent.mailboxId === child.mailboxId ? parent : null;
          this.parents.set(this.lookup(child)!.key, match);
        }
        if (parent) {
          if (!this.rows.has(parent.id)) next.push(parent);
          this.rows.set(parent.id, parent);
        }
      }
      const matches = new Map<string, Header[]>();
      for (const row of referenced) {
        const key = `${row.mailboxId}:rfc:${row.rfcMessageId}`;
        matches.set(key, [...(matches.get(key) ?? []), row]);
      }
      for (const key of byRfc.keys()) {
        const rows = matches.get(key) ?? [];
        if (rows.length > 1) {
          this.ambiguousParents.add(key);
          continue;
        }
        const parent = rows[0] ?? null;
        this.parents.set(key, parent);
        if (parent) {
          if (!this.rows.has(parent.id)) next.push(parent);
          this.rows.set(parent.id, parent);
        }
      }
      frontier = next;
    }
  }

  private async parent(row: Header): Promise<{ row: Header | null; complete: boolean }> {
    const lookup = this.lookup(row);
    if (!lookup) return { row: null, complete: true };
    const { key, rfc } = lookup;
    if (this.ambiguousParents.has(key)) return { row: null, complete: false };
    if (this.parents.has(key)) return { row: this.parents.get(key)!, complete: true };
    if (row.replyToId && this.rows.has(row.replyToId)) {
      const found = this.rows.get(row.replyToId)!;
      return {
        row: found.mailboxId === row.mailboxId ? found : null,
        complete: true,
      };
    }
    if (this.remainingReads <= 0) return { row: null, complete: false };
    this.remainingReads--;
    const matches = await this.db
      .select(metadata)
      .from(mail)
      .where(
        and(
          eq(mail.organizationId, this.orgId),
          eq(mail.mailboxId, row.mailboxId),
          row.replyToId ? eq(mail.id, row.replyToId) : eq(mail.rfcMessageId, rfc!),
        ),
      )
      .limit(2);
    if (matches.length > 1) return { row: null, complete: false };
    const found = matches[0] ?? null;
    this.parents.set(key, found);
    if (found) this.rows.set(found.id, found);
    return { row: found, complete: true };
  }

  async resolve(row: Header, trail = new Set<string>()): Promise<Resolved> {
    const cached = this.resolved.get(row.id);
    if (cached) return cached;
    const participants = conversationAudience(row, this.addresses.get(row.mailboxId));
    const references = parseRfcMessageIds(row.references);
    const ownId = parseRfcMessageIds(row.rfcMessageId);
    const replyIds = parseRfcMessageIds(row.inReplyTo);
    let root: Resolved["root"] = references.length
      ? { kind: "rfc", value: references[0]! }
      : replyIds.length === 1
        ? { kind: "rfc", value: replyIds[0]! }
        : ownId.length === 1
          ? { kind: "rfc", value: ownId[0]! }
          : { kind: "local", value: row.id };
    let linked =
        Boolean(participants) && !this.ambiguousIds.has(`${row.mailboxId}:${row.rfcMessageId}`),
      parentMailId: string | null = null;
    if (trail.has(row.id) || trail.size >= 16) linked = false;
    else {
      const parent = await this.parent(row);
      if (!parent.complete) linked = false;
      if (parent.row) {
        const prior = await this.resolve(parent.row, new Set([...trail, row.id]));
        if (!prior.conversation.linked) linked = false;
        root = prior.root;
        if (linked)
          parentMailId =
            JSON.stringify(participants) === JSON.stringify(prior.conversation.participants)
              ? prior.conversation.parentMailId
              : parent.row.id;
      }
    }
    if (!linked) root = { kind: "local", value: row.id };
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(
        JSON.stringify([this.orgId, row.mailboxId, root, linked ? participants : row.id]),
      ),
    );
    const result: Resolved = {
      root,
      conversation: {
        id: [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join(""),
        linked,
        participants: participants ?? [],
        parentMailId,
      },
    };
    this.resolved.set(row.id, result);
    return result;
  }
}

export async function describeConversations(db: Database, orgId: string, ids: string[]) {
  const unique = [...new Set(ids)];
  const rows = await db
    .select(metadata)
    .from(mail)
    // Unary + keeps SQLite on the primary key instead of a workspace index.
    .where(and(sql`+${mail.organizationId} = ${orgId}`, inArray(mail.id, unique)));
  if (rows.length !== unique.length)
    throw new HTTPException(404, { message: "Message not found." });
  const reader = new ConversationReader(db, orgId);
  await reader.prime(rows);
  await reader.prefetch(rows);
  const conversations = [];
  for (const row of rows)
    conversations.push({
      mailId: row.id,
      conversation: (await reader.resolve(row)).conversation,
    });
  return { conversations };
}

export async function readConversation(db: Database, orgId: string, id: string, cursor?: string) {
  const [anchor] = await db
    .select(metadata)
    .from(mail)
    .where(and(eq(mail.organizationId, orgId), eq(mail.id, id)))
    .limit(1);
  if (!anchor) throw new HTTPException(404, { message: "Message not found." });
  const reader = new ConversationReader(db, orgId);
  await reader.prime([anchor]);
  await reader.prefetch([anchor]);
  const resolved = await reader.resolve(anchor);
  const { root, conversation } = resolved;
  const scope = and(eq(mail.organizationId, orgId), eq(mail.mailboxId, anchor.mailboxId));
  const seed =
    root.kind === "rfc"
      ? sql`SELECT id, rfc FROM (SELECT ${mail.id} AS id, ${mail.rfcMessageId} AS rfc FROM ${mail} WHERE ${scope} AND ${or(
          eq(mail.rfcMessageId, root.value),
          sql`EXISTS (SELECT 1 FROM json_each(${mail.references}) AS ref WHERE ref.value = ${root.value})`,
          sql`EXISTS (SELECT 1 FROM json_each(${mail.inReplyTo}) AS ref WHERE ref.value = ${root.value})`,
        )} LIMIT ${MAX_FAMILY + 1})`
      : sql`SELECT id, rfc_message_id AS rfc FROM mail WHERE id = ${root.value}`;
  // Descendants by local reply and by Message-ID: a reply whose References
  // name only its parent (Apple Mail on iOS) never names the root.
  const family = !conversation.linked
    ? eq(mail.id, id)
    : inArray(
        mail.id,
        sql`(WITH RECURSIVE family(id, rfc) AS (
      ${seed} UNION
      SELECT child.id, child.rfc_message_id FROM family AS parent CROSS JOIN mail AS child ON child.reply_to_id = parent.id
      WHERE child.organization_id = ${orgId} AND child.mailbox_id = ${anchor.mailboxId}
      UNION
      SELECT child.id, child.rfc_message_id FROM family AS parent CROSS JOIN mail AS child
        ON ${rfcParent("child")} = parent.rfc
      WHERE parent.rfc IS NOT NULL AND child.organization_id = ${orgId} AND child.mailbox_id = ${anchor.mailboxId}
      LIMIT ${MAX_FAMILY + 1}
    ) SELECT id FROM family)`,
      );
  const rows = await db
    .select(metadata)
    .from(mail)
    .where(and(scope, family))
    .orderBy(desc(mail.receivedAt), desc(mail.id))
    .limit(MAX_FAMILY + 1);
  if (rows.length > MAX_FAMILY)
    throw new HTTPException(409, {
      message:
        "This email thread is too large to group safely. Its individual messages remain available.",
    });
  await reader.prime(rows);
  await reader.prefetch(rows);
  const matching: Header[] = [];
  for (const row of rows) {
    if (
      row.id !== id &&
      (row.folder === "drafts" ||
        (["spam", "trash"].includes(anchor.folder)
          ? row.folder !== anchor.folder
          : ["spam", "trash"].includes(row.folder)))
    )
      continue;
    if ((await reader.resolve(row)).conversation.id === conversation.id) matching.push(row);
  }
  const offset = cursor ? matching.findIndex((row) => row.id === cursor) + 1 : 0;
  if (cursor && !offset)
    throw new HTTPException(404, {
      message: "Conversation position not found.",
    });
  const page = matching.slice(offset, offset + 25);
  const messages = page.length
    ? await db
        .select()
        .from(mail)
        .where(
          and(
            scope,
            inArray(
              mail.id,
              page.map((row) => row.id),
            ),
          ),
        )
    : [];
  const positions = new Map(page.map((row, at) => [row.id, at]));
  messages.sort((a, b) => positions.get(b.id)! - positions.get(a.id)!);
  return {
    conversation,
    messages,
    nextCursor: matching.length > offset + 25 ? page.at(-1)!.id : null,
  };
}
