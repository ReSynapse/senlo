import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";

export const taskActivityState = z.enum(["created", "creating", "needs_review", "not_created"]);
export type TaskActivityState = z.output<typeof taskActivityState>;
export const taskActivitySchema = z.object({
  id: z.uuid(),
  attemptId: z.uuid(),
  provider: z.literal("notion"),
  title: z.string().max(200),
  dueDate: z.iso.date().nullable(),
  state: taskActivityState,
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  source: z.object({ id: z.string().min(1).max(64), subject: z.string() }).nullable(),
  pageUrl: z
    .string()
    .regex(/^https:\/\/www\.notion\.so\/[a-f0-9]{32}$/)
    .nullable(),
  captured: z.boolean(),
});
export type TaskActivity = z.output<typeof taskActivitySchema>;
export const taskActivityFilter = z.enum(["all", "needs_review", "created"]);
export type TaskActivityFilter = z.output<typeof taskActivityFilter>;
export const taskActivityCursor = z
  .string()
  .max(80)
  .regex(/^\d{1,16}:[a-f0-9-]{36}$/)
  .refine((value) => {
    const [time, id] = value.split(":");
    return Number.isSafeInteger(Number(time)) && z.uuid().safeParse(id).success;
  });
export const listWorkspaceTasks = defineEndpoint({
  method: "GET",
  path: "/api/tasks",
  query: z.object({
    cursor: taskActivityCursor.optional(),
    filter: taskActivityFilter.default("all"),
    sourceMailId: z.string().min(1).max(64).optional(),
  }),
  response: z.object({
    tasks: z.array(taskActivitySchema).max(30),
    nextCursor: taskActivityCursor.nullable(),
  }),
});
