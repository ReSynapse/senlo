import { and, desc, eq, lt, or, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { listWorkspaceTasks, type TaskActivityState } from "../../core/contracts/tasks.ts";
import { notionId } from "../../core/contracts/notion-types.ts";
import { mail } from "../db/schema/mail.ts";
import { notionTask, notionTaskAttempt } from "../db/schema/notion.ts";
import type { AppEnv } from "../env.ts";
import { requireMembership, requireSession, sessionUser } from "../middleware/session.ts";
import { assertNotionTaskActor } from "../notion-connection.ts";
import { HTTPException } from "hono/http-exception";
import { handle } from "./handle.ts";

const PAGE_SIZE = 30;
export function tasksRoutes(app: Hono<AppEnv>) {
  handle(app, listWorkspaceTasks, requireSession, requireMembership, async (c, { query }) => {
    const organizationId = c.var.membership.organizationId;
    const actor = {
      organizationId,
      userId: sessionUser(c).id,
      sessionId: c.var.session!.session.id,
    };
    await assertNotionTaskActor(c.env, actor);
    if (query.sourceMailId) {
      const [source] = await c.var.db
        .select({ id: mail.id })
        .from(mail)
        .where(and(eq(mail.id, query.sourceMailId), eq(mail.organizationId, organizationId)))
        .limit(1);
      if (!source) throw new HTTPException(404, { message: "Message not found." });
    }
    const now = Date.now();
    // A list is a pure journal read. Expired writing is uncertain, never a retry signal.
    const state = sql<TaskActivityState>`CASE
      WHEN ${notionTask.state} = 'conflict' OR ${notionTaskAttempt.state} IN ('unknown', 'conflict') THEN 'needs_review'
      WHEN ${notionTask.state} = 'created' AND ${notionTaskAttempt.state} = 'created' THEN 'created'
      WHEN ${notionTaskAttempt.state} = 'writing' AND ${notionTaskAttempt.leaseUntil} <= ${now} THEN 'needs_review'
      WHEN ${notionTaskAttempt.state} IN ('not_created', 'cancelled') OR (${notionTaskAttempt.state} = 'preparing' AND ${notionTaskAttempt.leaseUntil} <= ${now}) THEN 'not_created'
      WHEN ${notionTaskAttempt.state} IN ('preparing', 'writing') THEN 'creating'
      ELSE 'needs_review' END`;
    const [time, id] = query.cursor?.split(":") ?? [];
    const rows = await c.var.db
      .select({
        id: notionTask.id,
        attemptId: notionTaskAttempt.id,
        title: sql<string>`json_extract(${notionTaskAttempt.payload}, '$.snapshot.title')`,
        dueDate: sql<
          string | null
        >`json_extract(${notionTaskAttempt.payload}, '$.snapshot.dueDate')`,
        state,
        pageId: notionTask.pageId,
        createdAt: notionTask.createdAt,
        updatedAt: notionTaskAttempt.updatedAt,
        sourceId: mail.id,
        sourceSubject: mail.subject,
      })
      .from(notionTask)
      .innerJoin(
        notionTaskAttempt,
        and(
          eq(notionTaskAttempt.id, notionTask.activeAttemptId),
          eq(notionTaskAttempt.taskId, notionTask.id),
          eq(notionTaskAttempt.organizationId, organizationId),
        ),
      )
      .leftJoin(mail, and(eq(mail.id, notionTask.mailId), eq(mail.organizationId, organizationId)))
      .where(
        and(
          eq(notionTask.organizationId, organizationId),
          query.sourceMailId
            ? and(eq(notionTask.mailId, query.sourceMailId), eq(mail.id, query.sourceMailId))
            : undefined,
          time && id
            ? or(
                lt(notionTask.createdAt, Number(time)),
                and(eq(notionTask.createdAt, Number(time)), lt(notionTask.id, id)),
              )
            : undefined,
          query.filter === "all" ? undefined : sql`${state} = ${query.filter}`,
        ),
      )
      .orderBy(desc(notionTask.createdAt), desc(notionTask.id))
      .limit(PAGE_SIZE + 1);
    // Recheck the current verified member/session after the private read settles.
    await assertNotionTaskActor(c.env, actor);
    const tasks = rows.slice(0, PAGE_SIZE).map((row) => {
      const page = notionId.safeParse(row.pageId);
      return {
        id: row.id,
        attemptId: row.attemptId,
        provider: "notion" as const,
        title: row.title,
        dueDate: row.dueDate,
        state: row.state,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        source: row.sourceId ? { id: row.sourceId, subject: row.sourceSubject ?? "" } : null,
        pageUrl:
          row.state === "created" && page.success
            ? `https://www.notion.so/${page.data.replaceAll("-", "")}`
            : null,
        captured: c.env.APP_ENV === "development" && c.env.NOTION_PROVIDER_MODE === "captured",
      };
    });
    const last = tasks.at(-1);
    c.var.event.set({ taskCount: tasks.length, taskFilter: query.filter });
    return {
      tasks,
      nextCursor: rows.length > PAGE_SIZE && last ? `${last.createdAt}:${last.id}` : null,
    };
  });
}
