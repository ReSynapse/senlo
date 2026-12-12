import { ApiError } from "../../../src/core/api/client.ts";
import {
  EMAIL_ATTACHMENT_LIMIT,
  MAX_ATTACHMENT_BYTES,
} from "../../../src/core/contracts/attachments.ts";

/** A display name must never refer to the temporary directory itself or its parent. */
export function stagedFilename(filename: string) {
  return filename === "." || filename === ".." || /[/\\\0]/.test(filename)
    ? "attachment.bin"
    : filename;
}

/** Keep the private copy owned until removal of the picker's first cache copy succeeds. */
export async function cacheNativeSelection<T>(selection: {
  size: number;
  copy(): T | Promise<T>;
  removePickerCopy(): void | Promise<void>;
  removePrivateCopy(): void | Promise<void>;
}): Promise<T> {
  try {
    try {
      if (!Number.isSafeInteger(selection.size) || selection.size < 0)
        throw new ApiError(422, "file_size_unknown", "This file's size could not be verified.");
      if (selection.size > MAX_ATTACHMENT_BYTES)
        throw new ApiError(413, "attachment_too_large", EMAIL_ATTACHMENT_LIMIT);
      return await selection.copy();
    } finally {
      await selection.removePickerCopy();
    }
  } catch (caught) {
    await selection.removePrivateCopy();
    throw caught;
  }
}
