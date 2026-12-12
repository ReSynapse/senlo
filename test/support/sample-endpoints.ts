import { z } from "zod";
import { defineEndpoint } from "../../src/core/api/endpoint.ts";

// Sample contracts for API client tests; no Worker route serves them.

export const NOTE_MAX_LENGTH = 2_000;

export const noteSchema = z.object({
  id: z.string(),
  body: z.string(),
  createdAt: z.iso.datetime(),
});

export type Note = z.infer<typeof noteSchema>;

export const createNoteInput = z.object({
  body: z.string().trim().min(1, "Write something first.").max(NOTE_MAX_LENGTH),
});

export type CreateNoteInput = z.infer<typeof createNoteInput>;

export const listNotes = defineEndpoint({
  method: "GET",
  path: "/api/notes",
  response: z.object({ notes: z.array(noteSchema) }),
});

export const createNote = defineEndpoint({
  method: "POST",
  path: "/api/notes",
  body: createNoteInput,
  response: z.object({ note: noteSchema }),
  status: 201,
});

export const deleteNote = defineEndpoint({
  method: "DELETE",
  path: "/api/notes/:id",
  params: z.object({ id: z.string().min(1).max(64) }),
  response: z.object({ deleted: z.literal(true) }),
});
