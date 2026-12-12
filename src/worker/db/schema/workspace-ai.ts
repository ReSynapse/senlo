import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { organization, user } from "./auth.ts";

// Workspace choice to send mail content to AI (ADR 0176). A missing row means
// the default: AI processing is on. Only owners/admins change it.
export const workspaceAiSetting = sqliteTable("workspace_ai_setting", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organization.id, { onDelete: "cascade" }),
  mailAi: integer("mail_ai", { mode: "boolean" }).notNull(),
  updatedBy: text("updated_by").references(() => user.id, { onDelete: "set null" }),
  updatedAt: integer("updated_at").notNull(),
});
