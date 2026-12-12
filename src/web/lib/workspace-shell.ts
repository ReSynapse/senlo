import { createContext } from "preact";

/**
 * True for pages rendered inside the mailbox shell, whose rail already offers
 * sign out and the inbox; such pages leave those controls to the rail.
 */
export const InWorkspaceShell = createContext(false);

/**
 * What a settings page tells the mailbox shell it renders in. Null outside the shell.
 */
export const WorkspaceShell = createContext<{
  /** A mailbox's signature was saved; the open mailbox composes with it from now on. */
  signatureSaved(mailboxId: string, signature: string, logo: string | null): void;
} | null>(null);
