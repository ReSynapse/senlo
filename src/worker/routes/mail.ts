import { publicSignupEnabled } from "../public-mail.ts";
import {
  acceptCategorySuggestion,
  dismissCategorySuggestion,
  listCategorySuggestions,
} from "../category-suggestions.ts";
import { and, asc, count, eq, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import type { Hono } from "hono";
import { searchAgentMail } from "../../core/contracts/agents.ts";
import * as contracts from "../../core/contracts/mail.ts";
import { category, mail, mailbox, calendarEvent } from "../db/schema/index.ts";
import type { AppEnv } from "../env.ts";
import { sendingStopped } from "../operator-restrictions.ts";
import {
  requireSession,
  requireMembership,
  requireAdmin,
  sessionUser,
  rateLimit,
} from "../middleware/session.ts";
import {
  ensureMailbox,
  ownedMail,
  classifyMessage,
  searchMail,
  searchMailSummaries,
  editCategory,
  removeCategory,
  updateMessage,
  bulkUpdateMessages,
  restoreMessage,
  editMessageDraft,
  addCategory,
} from "../mail-service.ts";
import { sendOwnedDraft } from "../mail-send.ts";
import { cancelHeldSend, scheduleDraft, sendHeldNow } from "../mail-later.ts";
import { deleteMailForever, emptyFolder } from "../mail-deletion.ts";
import { oneClickUnsubscribe } from "../mail-unsubscribe.ts";
import { workspaceStorage } from "../storage-quota.ts";
import { hydrateMailHeaders } from "../mail-headers.ts";
import {
  MAIL_HTML_HEADERS,
  MAIL_HTML_HEADERS_WITH_IMAGES,
  imagesShownByDefault,
  mailHtmlDocument,
} from "../mail-html.ts";
import { handle } from "./handle.ts";
import {
  createHumanDraft,
  readDraftCreation,
  cancelHumanDraftCreation,
} from "../draft-creations.ts";
import { searchEvents, readEvent, addEvent, editEvent, removeEvent } from "../calendar-service.ts";
import {
  describeMailConversations,
  getMailConversation,
} from "../../core/contracts/mail-conversations.ts";
import { describeConversations, readConversation } from "../mail-conversations.ts";
import { preferredMailbox } from "../mailbox-settings.ts";

export function mailRoutes(app: Hono<AppEnv>) {
  const guards = [requireSession, requireMembership] as const;
  const limit = rateLimit((env) => env.AUTH_RATE_LIMITER, "mail-write");
  handle(app, contracts.listMailboxes, ...guards, async (c) => {
    await ensureMailbox(
      c.var.db,
      c.var.membership.organizationId,
      sessionUser(c),
      c.env.MAIL_DOMAIN || "example.org",
      {
        ownerEmail: c.env.WORKSPACE_OWNER_EMAIL,
        localPreview: c.env.APP_ENV === "development",
        publicSignup: publicSignupEnabled(c.env),
      },
    );
    const organizationId = c.var.membership.organizationId;
    const [mailboxes, [unread], stopped] = await Promise.all([
      c.var.db.select().from(mailbox).where(eq(mailbox.organizationId, organizationId)),
      c.var.db
        .select({ total: count() })
        .from(mail)
        .where(
          and(
            eq(mail.organizationId, organizationId),
            eq(mail.folder, "inbox"),
            // The literal lets SQLite count from the partial unread index.
            sql`${mail.unread} = 1`,
          ),
        ),
      sendingStopped(c.env.DB, organizationId),
    ]);
    const preferred = preferredMailbox(mailboxes, c.env.WORKSPACE_OWNER_EMAIL);
    return {
      mailboxes: preferred
        ? [preferred, ...mailboxes.filter((box) => box !== preferred)]
        : mailboxes,
      sendingStopped: stopped,
      inboxUnread: unread?.total ?? 0,
      classificationAvailable: Boolean(c.env.AI),
      deliveryMode:
        c.env.APP_ENV === "development"
          ? ("local" as const)
          : c.env.EMAIL
            ? ("cloudflare" as const)
            : ("unconfigured" as const),
    };
  });
  handle(app, searchAgentMail, ...guards, (c, { query }) =>
    searchMailSummaries(
      c.var.db,
      c.var.membership.organizationId,
      query,
      c.env.APP_URL || new URL(c.req.url).origin,
    ),
  );
  handle(app, contracts.listMail, ...guards, (c, { query }) =>
    searchMail(c.var.db, c.var.membership.organizationId, query),
  );
  handle(app, describeMailConversations, ...guards, (c, { body }) =>
    describeConversations(c.var.db, c.var.membership.organizationId, body.ids),
  );
  handle(app, getMailConversation, ...guards, (c, { params, query }) =>
    readConversation(c.var.db, c.var.membership.organizationId, params.id, query.cursor),
  );
  handle(app, contracts.getMail, ...guards, async (c, { params }) => ({
    message: await hydrateMailHeaders(
      c.env,
      await ownedMail(c.var.db, c.var.membership.organizationId, params.id),
    ),
  }));
  handle(app, contracts.mailHtmlDocument, ...guards, async (c, { params, query }) => {
    const message = await ownedMail(c.var.db, c.var.membership.organizationId, params.id);
    const images = query.images === "show" || imagesShownByDefault(message) ? "show" : "block";
    const headers = images === "show" ? MAIL_HTML_HEADERS_WITH_IMAGES : MAIL_HTML_HEADERS;
    for (const [name, value] of Object.entries(headers)) c.header(name, value);
    return mailHtmlDocument(
      c.env,
      c.var.membership.organizationId,
      params.id,
      new URL(c.req.url).origin,
      images,
    );
  });
  handle(app, contracts.updateMail, ...guards, limit, async (c, { params, body }) => ({
    message: await updateMessage(c.var.db, c.var.membership.organizationId, params.id, body),
  }));
  handle(app, contracts.bulkUpdateMail, ...guards, limit, async (c, { body }) =>
    bulkUpdateMessages(c.var.db, c.var.membership.organizationId, body.ids, body.patch),
  );
  handle(app, contracts.restoreMail, ...guards, limit, async (c, { params }) => ({
    message: await restoreMessage(c.var.db, c.var.membership.organizationId, params.id),
  }));
  handle(app, contracts.workspaceStorage, ...guards, (c) =>
    workspaceStorage(c.env, c.var.membership.organizationId),
  );
  // Permanent erasure of shared mail is an owner/admin action; members can still
  // move mail to Trash and restore it (ADR 0148).
  for (const [endpoint, folder, label] of [
    [contracts.emptyTrash, "trash", "Trash"],
    [contracts.emptySpam, "spam", "Spam"],
  ] as const)
    handle(app, endpoint, ...guards, requireAdmin, limit, async (c, { body }) => {
      if (body.workspaceId !== c.var.membership.organizationId)
        throw new HTTPException(409, {
          message: `Workspace changed. Reopen ${label} and review it before deleting.`,
        });
      const result = await emptyFolder(c.env, c.var.membership.organizationId, folder);
      c.var.event.set({ mailDeleted: result.deleted, mailKept: result.kept, emptied: folder });
      return result;
    });
  handle(app, contracts.unsubscribeMail, ...guards, limit, (c, { params }) =>
    oneClickUnsubscribe(c, params.id),
  );
  handle(
    app,
    contracts.deleteMailForever,
    ...guards,
    requireAdmin,
    limit,
    async (c, { params }) => {
      const result = await deleteMailForever(c.env, c.var.membership.organizationId, params.id);
      c.var.event.set({ mailDeleted: 1 });
      return result;
    },
  );
  handle(app, contracts.createDraft, ...guards, limit, (c, { body }) =>
    createHumanDraft(c, body.requestId, body),
  );
  handle(app, contracts.getDraftCreation, ...guards, (c, { params }) =>
    readDraftCreation(c, params.requestId),
  );
  handle(app, contracts.putDraftCreation, ...guards, limit, (c, { params, body }) =>
    createHumanDraft(c, params.requestId, body),
  );
  handle(app, contracts.cancelDraftCreation, ...guards, limit, (c, { params }) =>
    cancelHumanDraftCreation(c, params.requestId),
  );
  handle(app, contracts.editDraft, ...guards, limit, async (c, { params, body }) => ({
    message: await editMessageDraft(
      c.var.db,
      c.var.membership.organizationId,
      params.id,
      body,
      c.env,
    ),
  }));
  handle(app, contracts.sendDraft, ...guards, limit, async (c, { params, body }) => {
    const receipt = await sendOwnedDraft(
      c.env,
      c.var.db,
      c.var.membership.organizationId,
      params.id,
      sessionUser(c),
      c.var.email,
      body,
      {
        waitUntil(task) {
          try {
            c.executionCtx.waitUntil(task);
          } catch {
            /* No execution context in local tests. */
          }
        },
      },
    );
    c.var.event.set({ sendAttemptId: receipt.attempt.id, sendAttemptState: receipt.attempt.state });
    return receipt;
  });
  handle(app, contracts.scheduleDraft, ...guards, limit, async (c, { params, body }) => {
    const message = await scheduleDraft(
      c.env,
      c.var.db,
      c.var.membership.organizationId,
      params.id,
      sessionUser(c),
      body,
      { log: c.var.log },
    );
    c.var.event.set({ heldSendDelayMs: Math.max(0, body.sendAt - Date.now()) });
    return { message };
  });
  handle(app, contracts.cancelScheduledSend, ...guards, limit, async (c, { params }) => ({
    message: await cancelHeldSend(c.var.db, c.var.membership.organizationId, params.id),
  }));
  handle(app, contracts.sendScheduledNow, ...guards, limit, async (c, { params }) => ({
    message: await sendHeldNow(c.env, c.var.membership.organizationId, params.id, {
      capture: c.var.email,
      log: c.var.log,
      waitUntil(task) {
        try {
          c.executionCtx.waitUntil(task);
        } catch {
          /* No execution context in local tests. */
        }
      },
    }),
  }));
  handle(app, contracts.classifyMail, ...guards, limit, async (c, { params, body }) => ({
    message: (await classifyMessage(
      c.var.db,
      c.env,
      c.var.membership.organizationId,
      params.id,
      body.model,
    )) as contracts.Mail,
  }));
  handle(app, contracts.listCategories, ...guards, async (c) => ({
    categories: await c.var.db
      .select()
      .from(category)
      .where(eq(category.organizationId, c.var.membership.organizationId))
      .orderBy(asc(category.name)),
  }));
  handle(app, contracts.createCategory, ...guards, limit, async (c, { body }) => ({
    category: await addCategory(c.var.db, c.var.membership.organizationId, body),
  }));
  handle(app, contracts.updateCategory, ...guards, limit, async (c, { params, body }) => ({
    category: await editCategory(c.var.db, c.var.membership.organizationId, params.id, body),
  }));
  handle(app, contracts.deleteCategory, ...guards, limit, async (c, { params }) => {
    await removeCategory(c.var.db, c.var.membership.organizationId, params.id, c.env);
    return { deleted: true as const };
  });
  handle(app, contracts.listCategorySuggestions, ...guards, async (c) => ({
    suggestions: await listCategorySuggestions(c.var.db, c.var.membership.organizationId),
  }));
  handle(app, contracts.acceptCategorySuggestion, ...guards, limit, async (c, { params }) =>
    acceptCategorySuggestion(c.var.db, c.var.membership.organizationId, params.key),
  );
  handle(app, contracts.dismissCategorySuggestion, ...guards, limit, async (c, { params }) => {
    await dismissCategorySuggestion(c.var.db, c.var.membership.organizationId, params.key);
    return { dismissed: true as const };
  });
  handle(app, contracts.listEvents, ...guards, async (c, { query }) =>
    searchEvents(c.var.db, c.var.membership.organizationId, query),
  );
  handle(app, contracts.getEvent, ...guards, async (c, { params }) => ({
    event: await readEvent(c.var.db, c.var.membership.organizationId, params.id),
  }));
  handle(app, contracts.createEvent, ...guards, limit, async (c, { body }) => ({
    event: await addEvent(c.var.db, c.var.membership.organizationId, body),
  }));
  handle(app, contracts.updateEvent, ...guards, limit, async (c, { params, body }) => ({
    event: await editEvent(c.var.db, c.var.membership.organizationId, params.id, body),
  }));
  handle(app, contracts.deleteEvent, ...guards, limit, async (c, { params, query }) => {
    await removeEvent(c.var.db, c.var.membership.organizationId, params.id, c.env, query.scope);
    return { deleted: true as const };
  });
  handle(app, contracts.loadDemo, ...guards, limit, async (c) => {
    const orgId = c.var.membership.organizationId;
    const inbox = await ensureMailbox(
      c.var.db,
      orgId,
      sessionUser(c),
      c.env.MAIL_DOMAIN || "example.org",
      {
        ownerEmail: c.env.WORKSPACE_OWNER_EMAIL,
        localPreview: c.env.APP_ENV === "development",
        publicSignup: publicSignupEnabled(c.env),
      },
    );
    if (!inbox)
      throw new HTTPException(409, {
        message: "Ask a workspace administrator to create a mailbox first.",
      });
    const [existing] = await c.var.db
      .select()
      .from(mail)
      .where(and(eq(mail.organizationId, orgId), eq(mail.isDemo, true)))
      .limit(1);
    if (existing) return { loaded: true as const };
    const cats = await c.var.db.select().from(category).where(eq(category.organizationId, orgId));
    const samples = [
      [
        "Nina Patel",
        "nina@example.test",
        "A little space to think",
        "Hey,\n\nI’ve been thinking about our conversation yesterday. What if we gave ourselves a little space to explore the idea before we commit to the roadmap?\n\nI put together a few notes for Friday. No slides, just a coffee and a good conversation.\n\nCould we find half an hour next week?\n\nNina",
        "People",
      ],
      [
        "Julian Park",
        "julian@example.test",
        "The first version is ready",
        "The new prototypes are ready for your review. The onboarding is much simpler now. Let me know what you think before Monday.",
        "Work",
      ],
      [
        "Linear",
        "updates@example.test",
        "Your week, in perspective",
        "Here is this week’s product update. We shipped a cleaner project overview and faster search.",
        "Updates",
      ],
      [
        "Harbor Accounting",
        "billing@example.test",
        "Invoice INV-1042 for October",
        "Invoice INV-1042 covers October services. Total due: EUR 1,250.00 by 15 November.",
        "Invoices",
      ],
      [
        "Maya Chen",
        "maya@example.test",
        "Coffee next Thursday?",
        "I’ll be in town next week and would love to catch up. Somewhere near the station around 10?",
        "People",
      ],
      [
        "Studio North",
        "studio@example.test",
        "ReSynapse — identity explorations",
        "Three directions for the identity are ready. The quiet green direction is our favorite. Let’s walk through them together.",
        "Work",
      ],
      [
        "Alex Rivera",
        "alex@example.test",
        "A few notes from our call",
        "Thanks for the thoughtful conversation. I’ve collected the decisions and next steps. Looking forward to seeing where this goes.",
        "Work",
      ],
    ];
    const rows = samples.map((s, i) => ({
      id: crypto.randomUUID(),
      organizationId: orgId,
      mailboxId: inbox.id,
      senderName: s[0]!,
      from: s[1]!,
      to: inbox.address,
      subject: s[2]!,
      text: s[3]!,
      categoryId: cats.find((c) => c.name === s[4])?.id ?? null,
      isDemo: true,
      unread: i < 2,
      receivedAt: new Date(Date.now() - i * 3600000).toISOString(),
      // The sample newsletter offers one-click unsubscribe; the server answers
      // sample mail itself and never calls this address.
      unsubscribe:
        s[1] === "updates@example.test"
          ? { url: "https://example.test/unsubscribe/sample", mailto: null, oneClick: true }
          : null,
    }));
    await c.var.db.batch([
      c.var.db.insert(mail).values(rows[0]!),
      ...rows.slice(1).map((row) => c.var.db.insert(mail).values(row)),
    ]);
    const start = new Date();
    start.setDate(start.getDate() + 1);
    start.setHours(10, 0, 0, 0);
    await c.var.db.insert(calendarEvent).values({
      id: crypto.randomUUID(),
      organizationId: orgId,
      title: "Coffee with Nina",
      start: start.toISOString(),
      end: new Date(start.getTime() + 1800000).toISOString(),
      timezone: "Europe/Brussels",
      location: "The neighborhood café",
      sourceMailId: rows[0]!.id,
      isDemo: true,
    });
    return { loaded: true as const };
  });
}
