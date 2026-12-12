/**
 * Query keys. Every key starts with the authority scope (account, workspace and
 * role for the mailbox), so one account's rows can never answer another's read.
 */
export const mailKeys = {
  all: (scope: string) => ["mail", scope] as const,
  mailboxes: (scope: string) => ["mail", scope, "mailboxes"] as const,
  categories: (scope: string) => ["mail", scope, "categories"] as const,
  storage: (scope: string) => ["mail", scope, "storage"] as const,
  /** First page for one filter set; `filters` is the stable JSON of the list query. */
  list: (scope: string, filters: string) => ["mail", scope, "list", filters] as const,
  linkedEvents: (scope: string, mailId: string) => ["mail", scope, "events", mailId] as const,
  /** Every conversation's linked events, for invalidation after a calendar change. */
  allLinkedEvents: (scope: string) => ["mail", scope, "events"] as const,
};
