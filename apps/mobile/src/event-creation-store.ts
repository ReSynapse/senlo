import { storageAdapter } from "@better-auth/expo/client";
import * as SecureStore from "expo-secure-store";
import { createNativeEventCreationStore } from "../../../src/core/event-creation-storage.ts";

export const nativeEventCreationStore = createNativeEventCreationStore(storageAdapter(SecureStore));
