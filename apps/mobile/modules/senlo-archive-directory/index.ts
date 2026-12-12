import { requireOptionalNativeModule } from "expo-modules-core";
import type { NativeArchiveDirectoryModule } from "./src/types";
export * from "./src/types";
/** Expo Go/unsupported platforms stay available for the separate MBOX journey. */
export const nativeArchiveDirectoryModule =
  requireOptionalNativeModule<NativeArchiveDirectoryModule>("SenloArchiveDirectory");
