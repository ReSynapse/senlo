import { signal } from "@preact/signals";

/** What the Automations editor hands to the forwarding rule editor when the
 * person chooses "Forward to an address". Kept in memory only, for one
 * in-app navigation; a reload drops it. */
export interface ForwardHandoff {
  name: string;
  mailboxId: string;
  fromContains: string;
  toContains: string;
  subjectContains: string;
  bodyContains: string;
  /** A confirmed address chosen in the Automations editor, or "". */
  destinationId: string;
}
export const forwardHandoff = signal<ForwardHandoff | null>(null);
