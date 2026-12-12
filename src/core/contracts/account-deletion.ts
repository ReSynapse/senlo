import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";

/** What deleting the account does to each workspace the user belongs to. */
export const accountDeletionWorkspace = z.object({
  id: z.string(),
  name: z.string(),
  outcome: z.enum(["delete", "leave", "blocked"]),
  reason: z.enum(["transfer_ownership", "paid_plan", "domain_purchase"]).nullable(),
});
export type AccountDeletionWorkspace = z.output<typeof accountDeletionWorkspace>;

export const getAccountDeletion = defineEndpoint({
  method: "GET",
  path: "/api/account/deletion",
  response: z.object({
    workspaces: z.array(accountDeletionWorkspace).max(50),
    passwordAvailable: z.boolean(),
  }),
});
/** The typed confirmation is the account email. Fresh primary authentication
 * and an exact action proof are checked at the final write, never here. */
export const deleteAccount = defineEndpoint({
  method: "POST",
  path: "/api/account/deletion",
  body: z.object({ confirmation: z.string().trim().min(1).max(320) }),
  response: z.object({ deleted: z.literal(true) }),
  maxRequestBytes: 4096,
});
