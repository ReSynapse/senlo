import type { SendAttachment } from "../attachments.ts";
export interface OutgoingEmail {
  to: string;
  /** User-mail capture/transport metadata; template mail keeps its single recipient. */
  from?: string;
  toRecipients?: string[];
  cc?: string[];
  bcc?: string[];
  headers?: Record<string, string>;
  replyTo?: string;
  subject: string;
  text: string;
  html: string;
  /** Template name, logged instead of the recipient or body. */
  template: string;
  attachments?: SendAttachment[];
}

export interface EmailSender {
  /** Which provider handled the message; logged with every send. */
  readonly provider: string;
  send(message: OutgoingEmail): Promise<void>;
}
