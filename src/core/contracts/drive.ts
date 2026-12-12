import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";
import { attachmentSchema, attachmentType } from "./attachments.ts";
import { withoutBidiControls } from "../mail-file-metadata.ts";
import { SERVICE_POLICY } from "./service-policy.ts";

/** One request carries a whole file in this slice; resumable chunks come later. */
export const MAX_DRIVE_UPLOAD_BYTES = 25 * 1024 * 1024;
export const DRIVE_TRASH_DAYS = SERVICE_POLICY.driveTrashRetentionDays;
export const DRIVE_PAGE_ITEMS = 500;

export const driveSpace = z.enum(["personal", "shared"]);
export type DriveSpace = z.infer<typeof driveSpace>;
const id = z.string().min(1).max(64);
/** Bidirectional controls are removed before checking, so a stored name
 * displays in the order it is written. */
export const driveName = z
  .string()
  .transform(withoutBidiControls)
  .pipe(
    z
      .string()
      .trim()
      .min(1, "Enter a name.")
      .max(255)
      .refine(
        // oxlint-disable-next-line no-control-regex -- names never carry path separators or control characters.
        (value) => !/[\x00-\x1f\x7f/\\]/.test(value) && value !== "." && value !== "..",
        "Use a name without slashes or control characters.",
      ),
  );

/** Names stored before Drive removed bidi controls are sent without them. */
const storedName = z.string().transform(withoutBidiControls);
export const driveItemSchema = z.object({
  id: z.string(),
  kind: z.enum(["folder", "file"]),
  name: storedName,
  type: z.string(),
  /** Bytes of the current version; null for folders and files still uploading. */
  size: z.number().int().min(0).nullable(),
  space: driveSpace,
  parentId: z.string().nullable(),
  state: z.enum(["pending", "ready"]),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  trashedAt: z.iso.datetime().nullable(),
});
export type DriveItem = z.infer<typeof driveItemSchema>;
const crumb = z.object({ id: z.string(), name: storedName });

export const listDrive = defineEndpoint({
  method: "GET",
  path: "/api/drive/items",
  query: z.object({ space: driveSpace, parentId: id.optional() }),
  response: z.object({
    items: z.array(driveItemSchema).max(DRIVE_PAGE_ITEMS),
    /** Folders from the space root to the listed folder. */
    path: z.array(crumb).max(64),
  }),
});
export const listDriveTrash = defineEndpoint({
  method: "GET",
  path: "/api/drive/trash",
  query: z.object({ space: driveSpace }),
  response: z.object({ items: z.array(driveItemSchema).max(DRIVE_PAGE_ITEMS) }),
});
export const DRIVE_SEARCH_RESULTS = 50;
/** Names in one space containing `q`, outside Trash and trashed folders. */
export const searchDrive = defineEndpoint({
  method: "GET",
  path: "/api/drive/search",
  query: z.object({ space: driveSpace, q: z.string().trim().min(1).max(100) }),
  response: z.object({ items: z.array(driveItemSchema).max(DRIVE_SEARCH_RESULTS) }),
});
const placement = { space: driveSpace, parentId: id.nullable(), requestId: z.uuid() };
export const createDriveFolder = defineEndpoint({
  method: "POST",
  path: "/api/drive/folders",
  status: 201,
  body: z.object({ ...placement, name: driveName }),
  response: z.object({ item: driveItemSchema }),
});
export const createDriveFile = defineEndpoint({
  method: "POST",
  path: "/api/drive/files",
  status: 201,
  body: z.object({
    ...placement,
    name: driveName,
    type: attachmentType,
    size: z.number().int().min(0).max(MAX_DRIVE_UPLOAD_BYTES),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  response: z.object({ item: driveItemSchema, uploadId: z.string() }),
});
export const uploadDriveContent = defineEndpoint({
  method: "PUT",
  path: "/api/drive/uploads/:id",
  params: z.object({ id }),
  body: z.instanceof(Uint8Array),
  requestEncoding: "bytes",
  maxRequestBytes: MAX_DRIVE_UPLOAD_BYTES,
  response: z.object({ item: driveItemSchema }),
});
export const downloadDriveFile = defineEndpoint({
  method: "GET",
  path: "/api/drive/items/:id/content",
  params: z.object({ id }),
  responseEncoding: "bytes",
  response: z.instanceof(Uint8Array),
});
export const updateDriveItem = defineEndpoint({
  method: "PATCH",
  path: "/api/drive/items/:id",
  params: z.object({ id }),
  body: z
    .object({ name: driveName.optional(), parentId: id.nullable().optional() })
    .refine(
      (value) => value.name !== undefined || value.parentId !== undefined,
      "Nothing to change.",
    ),
  response: z.object({ item: driveItemSchema }),
});
export const trashDriveItem = defineEndpoint({
  method: "POST",
  path: "/api/drive/items/:id/trash",
  params: z.object({ id }),
  response: z.object({ item: driveItemSchema }),
});
export const restoreDriveItem = defineEndpoint({
  method: "POST",
  path: "/api/drive/items/:id/restore",
  params: z.object({ id }),
  response: z.object({ item: driveItemSchema }),
});
export const deleteDriveItem = defineEndpoint({
  method: "DELETE",
  path: "/api/drive/items/:id",
  params: z.object({ id }),
  response: z.object({ deleted: z.literal(true) }),
});

/** Ready versions kept per file besides the current one (docs/drive.md). */
export const DRIVE_KEPT_VERSIONS = 10;
export const driveVersionSchema = z.object({
  id: z.string(),
  size: z.number().int().min(0),
  current: z.boolean(),
  createdAt: z.iso.datetime(),
});
export type DriveVersion = z.infer<typeof driveVersionSchema>;
export const listDriveVersions = defineEndpoint({
  method: "GET",
  path: "/api/drive/items/:id/versions",
  params: z.object({ id }),
  response: z.object({ versions: z.array(driveVersionSchema).max(DRIVE_KEPT_VERSIONS + 1) }),
});
/** Reserves a new version of a file; its bytes go to `uploadDriveContent`. */
export const createDriveVersion = defineEndpoint({
  method: "POST",
  path: "/api/drive/items/:id/versions",
  status: 201,
  params: z.object({ id }),
  body: z.object({
    requestId: z.uuid(),
    size: z.number().int().min(0).max(MAX_DRIVE_UPLOAD_BYTES),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  response: z.object({ item: driveItemSchema, uploadId: z.string() }),
});
export const downloadDriveVersion = defineEndpoint({
  method: "GET",
  path: "/api/drive/items/:id/versions/:versionId/content",
  params: z.object({ id, versionId: id }),
  responseEncoding: "bytes",
  response: z.instanceof(Uint8Array),
});
/** Makes an earlier version current again; no version is removed. */
export const restoreDriveVersion = defineEndpoint({
  method: "POST",
  path: "/api/drive/items/:id/versions/:versionId/restore",
  params: z.object({ id, versionId: id }),
  response: z.object({ item: driveItemSchema }),
});

/** Copies the current version of a Drive file onto an idle draft. Retrying
 * with the same upload ID returns the attachment already made. */
export const attachDriveFile = defineEndpoint({
  method: "POST",
  path: "/api/drive/items/:id/attach",
  params: z.object({ id }),
  status: 201,
  body: z.object({ mailId: id, uploadId: z.uuid() }),
  response: z.object({ attachment: attachmentSchema }),
});

/** Copies a ready mail attachment into Drive on the server. */
export const saveAttachmentToDrive = defineEndpoint({
  method: "POST",
  path: "/api/drive/files/from-attachment",
  status: 201,
  body: z.object({ ...placement, mailId: id, attachmentId: id }),
  response: z.object({ item: driveItemSchema }),
});
