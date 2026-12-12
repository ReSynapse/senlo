/** Preserve an attached RFC822 message as a file; parse only its outer message. */
export const MAIL_MIME_OPTIONS = Object.freeze({
  maxNestingDepth: 256,
  maxHeadersSize: 2 * 1024 * 1024,
  forceRfc822Attachments: true,
});
