import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { domain } from "./domains.ts";
import { mailbox } from "./mail.ts";
import { organization } from "./auth.ts";

export const mailDomainRouting = sqliteTable("mail_domain_routing", {
  domainId: text("domain_id")
    .primaryKey()
    .references(() => domain.id, { onDelete: "cascade" }),
  organizationId: text("organization_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" }),
  catchAllMailboxId: text("catch_all_mailbox_id").references(() => mailbox.id, {
    onDelete: "set null",
  }),
  revision: integer("revision").notNull().default(0),
});
