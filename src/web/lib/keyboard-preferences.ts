import { signal } from "@preact/signals";

// Single-key mailbox shortcuts (C to compose, / to search) on this device. Voice
// control and some assistive tools type letters as commands, so people can turn
// them off (WCAG 2.1.4). Escape and modified shortcuts are unaffected.
const KEY = "senlo:shortcuts:v1";

function read() {
  try {
    return localStorage.getItem(KEY) !== "off";
  } catch {
    return true;
  }
}

export const singleKeyShortcuts = signal(read());

export function setSingleKeyShortcuts(on: boolean) {
  singleKeyShortcuts.value = on;
  try {
    if (on) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, "off");
  } catch {
    // Without storage the choice lasts until reload.
  }
}
