import { nativeArchiveDirectoryModule } from "../modules/senlo-archive-directory";
import { createNativeDirectorySelection } from "./native-archive-directory-selection";
import type { NativeArchiveSession } from "./native-archive-store";

/** Expo Go keeps the separate MBOX path. Folder access requires our installed
 * native module; unavailable native code must never silently substitute files. */
export function createNativeProtonDirectory(storage: NativeArchiveSession) {
  const native = nativeArchiveDirectoryModule;
  if (!native || native.protocolVersion !== 1) return null;
  return createNativeDirectorySelection({
    native,
    store: storage.store,
    reserveCache: storage.reserveCache,
  });
}
