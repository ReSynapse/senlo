import { signal } from "@preact/signals";
import { undoSendWindow, type UndoSendWindow } from "../../core/mail-later.ts";

// How long Send waits for an undo on this device (ADR 0218). The server holds
// the message for that window, so closing the tab still sends it.
const KEY = "senlo:undo-send:v1";

function read() {
  try {
    return undoSendWindow(localStorage.getItem(KEY));
  } catch {
    return undoSendWindow(undefined);
  }
}

export const undoSendSeconds = signal<UndoSendWindow>(read());

export function setUndoSendSeconds(seconds: UndoSendWindow) {
  undoSendSeconds.value = seconds;
  try {
    localStorage.setItem(KEY, String(seconds));
  } catch {
    // Without storage the choice lasts until reload.
  }
}
