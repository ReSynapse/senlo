import { ApiError } from "../../../src/core/api/client.ts";
import * as DocumentPicker from "expo-document-picker";
import { Directory, File, Paths } from "expo-file-system";
import * as Sharing from "expo-sharing";
import { uuid } from "expo-modules-core";
import type { NativeFilesPort } from "../../../src/core/models/native-files.ts";
import { cacheNativeSelection, stagedFilename } from "./native-file-safety.ts";

let initialized = false;
function temporaryDirectory() {
  const root = new Directory(Paths.cache, "senlo-mail-files");
  // Only this app-owned namespace is swept; original user documents are never deleted.
  if (!initialized) {
    if (root.exists) root.delete();
    root.create({ intermediates: true });
    initialized = true;
  }
  const directory = new Directory(root, uuid.v4());
  directory.create();
  return directory;
}
function cleanup(directory: Directory) {
  return async () => {
    if (directory.exists) directory.delete();
  };
}
export const nativeFilesPort: NativeFilesPort = {
  async pick(isCurrent) {
    const result = await DocumentPicker.getDocumentAsync({
      copyToCacheDirectory: true,
      multiple: false,
      type: "*/*",
    });
    if (result.canceled) return null;
    const selected = result.assets[0];
    if (!selected) throw new ApiError(422, "file_missing", "No file was selected.");
    const original = new File(selected.uri);
    if (!isCurrent()) {
      if (original.uri.startsWith(Paths.cache.uri) && original.exists) original.delete();
      return null;
    }
    let directory: Directory | undefined;
    return cacheNativeSelection({
      size: original.size,
      async copy() {
        directory = temporaryDirectory();
        const copy = new File(directory, "selection.bin");
        await original.copy(copy);
        if (!isCurrent())
          throw Object.assign(new Error("File selection was cancelled."), { name: "AbortError" });
        return {
          filename: selected.name,
          type: selected.mimeType || "application/octet-stream",
          size: copy.size,
          read: () => copy.bytes(),
          dispose: cleanup(directory),
        };
      },
      removePickerCopy() {
        if (original.uri.startsWith(Paths.cache.uri) && original.exists) original.delete();
      },
      removePrivateCopy() {
        if (directory?.exists) directory.delete();
      },
    });
  },
  async stage(filename, content) {
    const directory = temporaryDirectory();
    try {
      const file = new File(directory, stagedFilename(filename));
      file.create();
      if (typeof content === "string") file.write(content, { encoding: "base64" });
      else file.write(content);
      return {
        dispose: cleanup(directory),
        async share(isCurrent) {
          if (!(await Sharing.isAvailableAsync()))
            throw new ApiError(
              503,
              "sharing_unavailable",
              "File sharing is unavailable on this device.",
            );
          if (isCurrent()) await Sharing.shareAsync(file.uri);
        },
      };
    } catch (caught) {
      if (directory.exists) directory.delete();
      throw caught;
    }
  },
};
