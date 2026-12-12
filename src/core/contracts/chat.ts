import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";

/** One chat turn. Chats are not saved; the client sends the whole history. */
export const MAX_CHAT_TURNS = 40;
export const MAX_CHAT_TURN_CHARS = 8_000;
export const MAX_CHAT_HISTORY_CHARS = 64_000;
/** Mail the user picked for one question. */
export const MAX_CHAT_MAILS = 20;
/** Attached mail is cut, oldest message first, beyond about this many tokens. */
export const CHAT_MAIL_TOKENS = 24_000;
/** Reply cap per answer. Reasoning models count hidden reasoning here too. */
export const CHAT_REPLY_TOKENS = 2_048;
/** Reply cap for turning a question into mailbox searches. */
export const CHAT_SEARCH_REPLY_TOKENS = 1_024;
/** Messages a mailbox search offers for review before anything is sent. */
export const MAX_CHAT_FOUND = 20;
/** Daily token budgets, reset at 00:00 UTC (ADR 0182). */
export const CHAT_USER_DAILY_TOKENS = 100_000;
export const CHAT_WORKSPACE_DAILY_TOKENS = 300_000;

const id = z.string().min(1).max(64);
export const chatTurn = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.string().trim().min(1).max(MAX_CHAT_TURN_CHARS),
});
export type ChatTurn = z.infer<typeof chatTurn>;

const budget = z.object({
  /** Tokens left today for this member, within the workspace's budget. */
  remainingTokens: z.number().int().min(0),
  dailyTokens: z.number().int().positive(),
  resetsAt: z.iso.datetime(),
});

/** Which mail an answer rests on, and which of its links came from nowhere. */
const grounding = {
  /** Attached messages left out to fit the context, oldest first. */
  omittedMailIds: z.array(z.string()).max(MAX_CHAT_MAILS),
  /** Mail IDs in the order the model saw them: `[n]` in the answer is `sources[n-1]`. */
  sources: z.array(z.string()).max(MAX_CHAT_MAILS),
  /** Links in the answer found in neither the mail nor the question; shown, not clickable. */
  unverifiedLinks: z.array(z.string().max(2_048)).max(50),
};

/** Whether chat is on here, which model answers and what it keeps. */
export const getChat = defineEndpoint({
  method: "GET",
  path: "/api/chat",
  response: z.object({
    enabled: z.boolean(),
    provider: z.string(),
    model: z.string(),
    /** The model's name for people. */
    modelName: z.string(),
    /** What the provider keeps, shown before anything is sent. */
    retention: z.string(),
    /** False when the workspace turned AI for mail off: questions work, mail cannot be attached. */
    mailAi: z.boolean(),
    budget,
  }),
});

/** Asks the model. Attached mail is named by ID and read by the server. */
export const sendChat = defineEndpoint({
  method: "POST",
  path: "/api/chat/messages",
  body: z
    .object({
      messages: z.array(chatTurn).min(1).max(MAX_CHAT_TURNS),
      mailIds: z.array(id).max(MAX_CHAT_MAILS),
    })
    .refine(
      (value) => value.messages.at(-1)?.role === "user",
      "The last message must be a question.",
    ),
  response: z.object({
    reply: z.string(),
    ...grounding,
    budget,
  }),
});

/** Summarizes picked messages, e.g. a conversation from the reader. Same
 * disclosure path, budget and limits as a question. */
export const summarizeChatMail = defineEndpoint({
  method: "POST",
  path: "/api/chat/summaries",
  body: z.object({ mailIds: z.array(id).min(1).max(MAX_CHAT_MAILS) }),
  response: z.object({ summary: z.string(), ...grounding, budget }),
});

const search = z.object({
  text: z.string().max(100).optional(),
  from: z.string().max(100).optional(),
  after: z.string().max(10).optional(),
  before: z.string().max(10).optional(),
});

/** A message a search found: what the review list shows, never its text. */
export const chatFoundMail = z.object({
  id,
  from: z.string(),
  subject: z.string(),
  receivedAt: z.string(),
});

/**
 * Ask-your-inbox, step one: the model turns the conversation into mailbox
 * searches (it sees no mail), and the server runs them in the caller's
 * workspace. The person reviews what was found and picks what to send.
 */
export const searchChatMail = defineEndpoint({
  method: "POST",
  path: "/api/chat/searches",
  body: z
    .object({ messages: z.array(chatTurn).min(1).max(MAX_CHAT_TURNS) })
    .refine(
      (value) => value.messages.at(-1)?.role === "user",
      "The last message must be a question.",
    ),
  response: z.object({
    searches: z.array(search).max(3),
    messages: z.array(chatFoundMail).max(MAX_CHAT_FOUND),
    budget,
  }),
});
