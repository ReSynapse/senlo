import { effect, type ReadonlySignal } from "@preact/signals";
import type { SessionStatus } from "../../core/models/session.ts";

// Only says this browser held a session last time; never identity or tokens.
const KEY = "senlo.session-expected";

/** True when the last settled start-up on this browser was signed in. */
export function sessionExpected() {
  try {
    return localStorage.getItem(KEY) === "1";
  } catch {
    return false;
  }
}

/** Keeps the hint in step with the session: set while signed in, cleared on sign-out. */
export function trackSessionExpected(status: ReadonlySignal<SessionStatus>) {
  return effect(() => {
    const current = status.value;
    try {
      if (current === "signed-out") localStorage.removeItem(KEY);
      else if (current !== "unknown" && current !== "unavailable") localStorage.setItem(KEY, "1");
    } catch {
      // Storage can be unavailable (private mode); start-up then reads in sequence.
    }
  });
}
