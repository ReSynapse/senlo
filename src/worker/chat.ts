import { and, desc, notInArray } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import {
  CHAT_MODEL_PROFILES,
  CHAT_SYSTEM_PROMPT,
  SEARCH_SYSTEM_PROMPT,
  SUMMARY_REQUEST,
  estimateTokens,
  parseSearchPlan,
  unverifiedLinks,
  withoutReasoning,
  type ChatProviderPort,
  type MailSearchPlan,
} from "../core/chat-provider.ts";
import {
  CHAT_MAIL_TOKENS,
  CHAT_REPLY_TOKENS,
  CHAT_SEARCH_REPLY_TOKENS,
  CHAT_USER_DAILY_TOKENS,
  CHAT_WORKSPACE_DAILY_TOKENS,
  MAX_CHAT_FOUND,
  MAX_CHAT_HISTORY_CHARS,
  type ChatTurn,
} from "../core/contracts/chat.ts";
import { aiRunOptions } from "./ai-gateway.ts";
import { attachmentRows } from "./attachments.ts";
import type { Database } from "./db/client.ts";
import type { AppBindings } from "./env.ts";
import { MAIL_AI_OFF_MESSAGE, mailAiEnabled } from "./mail-ai.ts";
import { mail as mailTable } from "./db/schema/index.ts";
import { mailFilters, ownedMail } from "./mail-service.ts";
import { assertLiveService } from "./recovery-mode.ts";

/** Development stand-in: answers without calling any model. */
export const CAPTURED_CHAT_MODEL = "captured";

/** The configured chat provider, or null when chat is off here (ADR 0182). */
export function chatProvider(env: AppBindings): ChatProviderPort | null {
  const model = env.CHAT_MODEL?.trim();
  if (!model) return null;
  if (model === CAPTURED_CHAT_MODEL) {
    if (env.APP_ENV !== "development") return null;
    return {
      provider: "Local test model",
      model: CAPTURED_CHAT_MODEL,
      modelName: CAPTURED_CHAT_MODEL,
      retention: "Nothing leaves this computer; no model is called.",
      async complete({ system, messages }) {
        const question = messages.at(-1)!.content;
        const mails = (messages.at(-1)!.content.match(/<mail /g) ?? []).length;
        const lastLine = question.split("\n").at(-1)!,
          asked = lastLine.slice(0, 120);
        // Searches use the question's longest word, so tests can steer them.
        const longest = asked
          .split(/[^\p{L}\p{N}]+/u)
          .reduce((a, b) => (b.length > a.length ? b : a), "");
        const text = system.startsWith(SEARCH_SYSTEM_PROMPT)
          ? JSON.stringify({ searches: longest.length >= 3 ? [{ text: longest }] : [] })
          : `Local test ${lastLine === SUMMARY_REQUEST ? "summary" : `answer for: ${asked}`}${
              mails ? ` (${mails} attached ${mails === 1 ? "message" : "messages"}) [1]` : ""
            }`;
        const chars = system.length + messages.reduce((sum, turn) => sum + turn.content.length, 0);
        return {
          text,
          inputTokens: estimateTokens(chars),
          outputTokens: estimateTokens(text.length),
        };
      },
    };
  }
  const ai = env.AI;
  if (!ai) return null;
  const profile = CHAT_MODEL_PROFILES[model];
  return {
    provider: "Cloudflare Workers AI",
    model,
    modelName: profile?.name ?? model,
    retention:
      "Sent through ReSynapse Mail's AI Gateway with logging and caching off. Cloudflare does not keep prompts or answers, and ReSynapse Mail stores only token counts.",
    async complete({ system, messages, maxTokens }) {
      const result = (await ai.run(
        model as Parameters<typeof ai.run>[0],
        {
          messages: [{ role: "system", content: system }, ...messages],
          [profile?.tokenLimit ?? "max_tokens"]: maxTokens,
          ...profile?.input,
        } as never,
        aiRunOptions(env),
      )) as {
        response?: unknown;
        choices?: { message?: { content?: unknown } }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      // Older models answer `response`; OpenAI-shaped ones `choices`. Any
      // separate reasoning field is ignored: only the answer is shown.
      const text = result?.choices?.[0]?.message?.content ?? result?.response;
      if (typeof text !== "string") throw new Error("Unexpected chat response shape.");
      return {
        text: withoutReasoning(text),
        inputTokens: result.usage?.prompt_tokens ?? 0,
        outputTokens: result.usage?.completion_tokens ?? 0,
      };
    },
  };
}

interface Caller {
  orgId: string;
  userId: string;
}

const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10);
const nextUtcMidnight = (now: number) => {
  const date = new Date(now);
  return new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1),
  ).toISOString();
};

/** Tokens left today for the caller: the smaller of their own and the workspace's. */
export async function chatBudget(env: AppBindings, caller: Caller, now = Date.now()) {
  const day = utcDay(now);
  const used = await env.DB.prepare(
    `SELECT coalesce(sum(tokens),0) AS workspace,
      coalesce(sum(CASE WHEN user_id=?2 THEN tokens END),0) AS mine
    FROM chat_usage WHERE organization_id=?1 AND day=?3`,
  )
    .bind(caller.orgId, caller.userId, day)
    .first<{ workspace: number; mine: number }>();
  return {
    remainingTokens: Math.max(
      0,
      Math.min(
        CHAT_USER_DAILY_TOKENS - (used?.mine ?? 0),
        CHAT_WORKSPACE_DAILY_TOKENS - (used?.workspace ?? 0),
      ),
    ),
    dailyTokens: CHAT_USER_DAILY_TOKENS,
    resetsAt: nextUtcMidnight(now),
  };
}

/** Holds `tokens` against both daily budgets in one statement, or refuses. */
async function reserve(env: AppBindings, caller: Caller, day: string, tokens: number) {
  const row = await env.DB.prepare(
    `INSERT INTO chat_usage(id,organization_id,user_id,day,tokens,requests)
    SELECT ?7,?1,?2,?3,?4,1 WHERE
      (SELECT coalesce(sum(tokens),0) FROM chat_usage WHERE organization_id=?1 AND day=?3) + ?4 <= ?6
      AND (SELECT coalesce(sum(tokens),0) FROM chat_usage WHERE organization_id=?1 AND day=?3 AND user_id=?2) + ?4 <= ?5
    ON CONFLICT(organization_id,day,user_id) DO UPDATE SET
      tokens=tokens+excluded.tokens, requests=requests+1
    RETURNING tokens`,
  )
    .bind(
      caller.orgId,
      caller.userId,
      day,
      tokens,
      CHAT_USER_DAILY_TOKENS,
      CHAT_WORKSPACE_DAILY_TOKENS,
      crypto.randomUUID(),
    )
    .first();
  return row !== null;
}

function settle(env: AppBindings, caller: Caller, day: string, reserved: number, actual: number) {
  return env.DB.prepare(
    `UPDATE chat_usage SET tokens=max(0,tokens-?4+?5)
    WHERE organization_id=?1 AND user_id=?2 AND day=?3`,
  )
    .bind(caller.orgId, caller.userId, day, reserved, actual)
    .run();
}

/** The picked messages as quoted plain text, newest kept when they do not
 * all fit. Each ID is read again under the caller's workspace, so a foreign,
 * deleted or no-longer-visible message is refused without saying which. */
async function mailContext(env: AppBindings, db: Database, orgId: string, ids: string[]) {
  const unique = [...new Set(ids)];
  const rows = [];
  for (const id of unique) {
    const message = await ownedMail(db, orgId, id);
    const files = await attachmentRows(env, orgId, id);
    rows.push({
      id,
      receivedAt: message.receivedAt,
      block: [
        `From: ${message.senderName ? `${message.senderName} <${message.from}>` : message.from}`,
        `To: ${message.to}`,
        `Date: ${message.receivedAt}`,
        `Subject: ${message.subject}`,
        ...(files.length ? [`Attachments: ${files.map((file) => file.filename).join(", ")}`] : []),
        "",
        message.text.trim(),
      ].join("\n"),
    });
  }
  rows.sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
  const budget = CHAT_MAIL_TOKENS * 4,
    kept: typeof rows = [],
    omitted: string[] = [];
  let used = 0;
  for (const row of rows) {
    const room = budget - used;
    if (row.block.length <= room) {
      kept.push(row);
      used += row.block.length;
    } else if (!kept.length) {
      // The newest message alone is too long: keep its start.
      kept.push({
        ...row,
        block: `${row.block.slice(0, room)}\n[The rest of this message was cut.]`,
      });
      used = budget;
    } else omitted.push(row.id);
  }
  kept.reverse();
  return {
    text: kept.map((row, index) => `<mail n="${index + 1}">\n${row.block}\n</mail>`).join("\n\n"),
    sources: kept.map((row) => row.id),
    omitted: omitted.reverse(),
  };
}

/**
 * One model call under both daily budgets: the estimate is reserved before
 * the call and settled to the provider's count after; a failure gives it back.
 */
async function metered(
  env: AppBindings,
  caller: Caller,
  provider: ChatProviderPort,
  request: { system: string; messages: ChatTurn[]; maxTokens: number },
  onFailure: (error: unknown) => void,
  now: number,
) {
  const chars =
    request.system.length + request.messages.reduce((sum, turn) => sum + turn.content.length, 0);
  const day = utcDay(now),
    estimate = estimateTokens(chars) + request.maxTokens;
  if (!(await reserve(env, caller, day, estimate))) {
    const { resetsAt } = await chatBudget(env, caller, now);
    throw new HTTPException(429, {
      message: `Today's chat allowance is used up. It resets at ${resetsAt.slice(11, 16)} UTC.`,
    });
  }
  let answer;
  try {
    answer = await provider.complete(request);
  } catch (error) {
    await settle(env, caller, day, estimate, 0);
    onFailure(error);
    throw new HTTPException(503, { message: "The model did not answer. Try again." });
  }
  await settle(env, caller, day, estimate, answer.inputTokens + answer.outputTokens);
  return answer;
}

function requireProvider(env: AppBindings) {
  assertLiveService(env);
  const provider = chatProvider(env);
  if (!provider) throw new HTTPException(404, { message: "AI chat is not available here." });
  return provider;
}

function checkHistory(messages: ChatTurn[]) {
  const chars = messages.reduce((sum, turn) => sum + turn.content.length, 0);
  if (chars > MAX_CHAT_HISTORY_CHARS)
    throw new HTTPException(413, { message: "This chat is too long. Start a new chat." });
}

/** The workspace's AI switch covers mail sent to chat too (ADR 0176). */
async function requireMailAi(env: AppBindings, orgId: string) {
  if (!(await mailAiEnabled(env.DB, orgId)))
    throw new HTTPException(409, { message: MAIL_AI_OFF_MESSAGE });
}

/** Answers one question. Nothing the user or their mail says is stored or
 * logged; the budget row records token counts only. */
export async function sendChat(
  env: AppBindings,
  db: Database,
  caller: Caller,
  input: { messages: ChatTurn[]; mailIds: string[] },
  onFailure: (error: unknown) => void,
  now = Date.now(),
) {
  const provider = requireProvider(env);
  checkHistory(input.messages);
  if (input.mailIds.length) await requireMailAi(env, caller.orgId);
  const mail = input.mailIds.length
    ? await mailContext(env, db, caller.orgId, input.mailIds)
    : { text: "", sources: [], omitted: [] };
  const messages = input.messages.map((turn) => ({ ...turn }));
  if (mail.text) {
    const last = messages.at(-1)!;
    last.content = `${mail.text}\n\n${last.content}`;
  }
  const answer = await metered(
    env,
    caller,
    provider,
    { system: CHAT_SYSTEM_PROMPT, messages, maxTokens: CHAT_REPLY_TOKENS },
    onFailure,
    now,
  );
  return {
    reply: answer.text,
    omittedMailIds: mail.omitted,
    sources: mail.sources,
    unverifiedLinks: unverifiedLinks(answer.text, [
      mail.text,
      ...input.messages.map((turn) => turn.content),
    ]),
    budget: await chatBudget(env, caller, now),
    usage: { inputTokens: answer.inputTokens, outputTokens: answer.outputTokens },
  };
}

/** Summarizes picked messages with the fixed request; same path as a question. */
export async function summarizeChatMail(
  env: AppBindings,
  db: Database,
  caller: Caller,
  input: { mailIds: string[] },
  onFailure: (error: unknown) => void,
  now = Date.now(),
) {
  const { reply, ...rest } = await sendChat(
    env,
    db,
    caller,
    { messages: [{ role: "user", content: SUMMARY_REQUEST }], mailIds: input.mailIds },
    onFailure,
    now,
  );
  return { summary: reply, ...rest };
}

/** UTC bounds for a plan's calendar dates; `before` includes its whole day. */
const dayStart = (day: string, offsetDays = 0) => {
  const date = new Date(`${day}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime())) return undefined;
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date.toISOString();
};

/** Runs one search in the caller's workspace, leaving out Trash and Spam.
 * Returns what the review list shows; no message text leaves this function. */
async function runSearch(db: Database, orgId: string, plan: MailSearchPlan) {
  const after = plan.after ? dayStart(plan.after) : undefined,
    before = plan.before ? dayStart(plan.before, 1) : undefined;
  const filters = await mailFilters(db, orgId, {
    q: plan.text ?? plan.from,
    ...(after ? { after } : {}),
    ...(before ? { before } : {}),
  });
  const rows = await db
    .select({
      id: mailTable.id,
      from: mailTable.from,
      senderName: mailTable.senderName,
      subject: mailTable.subject,
      receivedAt: mailTable.receivedAt,
    })
    .from(mailTable)
    .where(and(filters, notInArray(mailTable.folder, ["trash", "spam"])))
    .orderBy(desc(mailTable.receivedAt), desc(mailTable.id))
    .limit(plan.text && plan.from ? 50 : MAX_CHAT_FOUND);
  const sender = plan.text && plan.from ? plan.from.toLowerCase() : null;
  return rows.filter(
    (row) =>
      !sender ||
      row.from.toLowerCase().includes(sender) ||
      row.senderName.toLowerCase().includes(sender),
  );
}

/**
 * Ask-your-inbox, step one. The model sees the conversation, never mail, and
 * proposes searches; the server runs them under the caller's membership and
 * returns sender, subject and date for review. Nothing found is sent anywhere
 * until the person picks it and asks.
 */
export async function searchChatMail(
  env: AppBindings,
  db: Database,
  caller: Caller,
  input: { messages: ChatTurn[] },
  onFailure: (error: unknown) => void,
  now = Date.now(),
) {
  const provider = requireProvider(env);
  checkHistory(input.messages);
  await requireMailAi(env, caller.orgId);
  const today = new Date(now).toISOString().slice(0, 10);
  const answer = await metered(
    env,
    caller,
    provider,
    {
      system: `${SEARCH_SYSTEM_PROMPT} Today is ${today}.`,
      messages: input.messages,
      maxTokens: CHAT_SEARCH_REPLY_TOKENS,
    },
    onFailure,
    now,
  );
  const searches = parseSearchPlan(answer.text) ?? [];
  const found = new Map<string, Awaited<ReturnType<typeof runSearch>>[number]>();
  for (const plan of searches)
    for (const row of await runSearch(db, caller.orgId, plan)) found.set(row.id, row);
  const messages = [...found.values()]
    .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt) || b.id.localeCompare(a.id))
    .slice(0, MAX_CHAT_FOUND)
    .map((row) => ({
      id: row.id,
      from: row.senderName || row.from,
      subject: row.subject || "(no subject)",
      receivedAt: row.receivedAt,
    }));
  return {
    searches,
    messages,
    budget: await chatBudget(env, caller, now),
    usage: { inputTokens: answer.inputTokens, outputTokens: answer.outputTokens },
  };
}
