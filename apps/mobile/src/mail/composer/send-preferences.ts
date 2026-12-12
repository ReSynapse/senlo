import { signal } from "@preact/signals-core";
import { storageAdapter } from "@better-auth/expo/client";
import * as SecureStore from "expo-secure-store";
import { undoSendWindow, type UndoSendWindow } from "../../../../../src/core/mail-later.ts";

// How long Send waits for an undo on this device, like the web app's
// localStorage choice (ADR 0218). The server holds the message for that
// window, so closing the app still sends it.
const storage = storageAdapter(SecureStore),
  KEY = "senlo.undo-send.v1";

function read() {
  try {
    return undoSendWindow(storage.getItem(KEY));
  } catch {
    return undoSendWindow(undefined);
  }
}

export const undoSendSeconds = signal<UndoSendWindow>(read());

export function setUndoSendSeconds(seconds: UndoSendWindow) {
  undoSendSeconds.value = seconds;
  try {
    storage.setItem(KEY, String(seconds));
  } catch {
    // Without storage the choice lasts until the app restarts.
  }
}
