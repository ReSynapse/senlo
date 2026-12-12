import type { Hono } from "hono";
import { listContacts } from "../../core/contracts/contacts.ts";
import { workspaceContacts } from "../contacts.ts";
import type { AppEnv } from "../env.ts";
import { requireMembership, requireSession } from "../middleware/session.ts";
import { handle } from "./handle.ts";

export function contactRoutes(app: Hono<AppEnv>) {
  handle(app, listContacts, requireSession, requireMembership, async (c, { query }) => {
    const contacts = await workspaceContacts(c.env, c.var.membership.organizationId, query.q);
    // Counts only: the query and the people found stay out of logs.
    c.var.event.set({ contactSuggestions: contacts.length });
    return { contacts };
  });
}
