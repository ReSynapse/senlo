/** Service-wide retention and storage policy. The Worker enforces these values
 * and the public policy pages quote them, so both always agree (ADR 0142). */
export const SERVICE_POLICY = Object.freeze({
  /** Messages in Trash are deleted forever this long after they entered Trash. */
  trashRetentionDays: 30,
  /** Messages in Spam are deleted forever this long after they entered Spam. */
  spamRetentionDays: 30,
  /** Drive items in Trash are deleted forever this long after they were trashed. */
  driveTrashRetentionDays: 30,
  /** Stored message bodies, inbound originals and files per workspace. */
  workspaceStorageBytes: 15 * 1024 ** 3,
  /** Share of the quota at which the app warns before refusing new mail. */
  storageWarningRatio: 0.9,
  /** Expired sessions (with sign-in IP and user agent) are deleted this long after expiry. */
  expiredSessionRetentionDays: 30,
  /** Answered or cancelled invitations (with the invitee's email) are deleted this long
   * after they were sent; unanswered ones this long after they expired. */
  closedInvitationRetentionDays: 30,
  /** Send records of messages deleted forever are deleted this long after the send;
   * the longest sending quota window is one day. */
  deletedMailSendRecordRetentionDays: 7,
  /** A sender gets one automatic reply per mailbox in this period, and the keyed
   * marker that remembers it is deleted once the period has passed (ADR 0232). */
  autoReplyWindowDays: 4,
  /** Deleted data leaves every backup within this period (ADR 0157 rotation). */
  backupRetentionDays: 35,
  /** Workers Logs keep diagnostics this long on Workers Paid before deletion. */
  diagnosticLogRetentionDays: 7,
});

export const DAY_MS = 24 * 60 * 60 * 1000;

/** "15 GB" style label for policy copy; binary units, rounded to one decimal. */
export function formatStorageBytes(bytes: number) {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes,
    unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${unit ? Math.round(value * 10) / 10 : value} ${units[unit]}`;
}
