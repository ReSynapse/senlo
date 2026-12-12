/** Existing reader response bound; shared with the streaming renderer. */
export const MAIL_HTML_DOCUMENT_CODE_UNITS = 16 * 1024 * 1024;
/** Bounds URL parsing, warning URLs and the public link review page. */
export const MAIL_LINK_CODE_UNITS = 4096;

export function mailWebUrl(value: string, base?: string): URL | null {
  if (value.length > MAIL_LINK_CODE_UNITS) return null;
  try {
    const url = base ? new URL(value, base) : new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") &&
      url.href.length <= MAIL_LINK_CODE_UNITS
      ? url
      : null;
  } catch {
    return null;
  }
}

const ADDRESS_TEXT = /^(?:https?:\/\/)?(?:[a-z0-9-]+\.)+[a-z]{2,}(?:[/:?#]|$)/i;
const site = (url: URL) => url.hostname.replace(/^www\./, "");

/** The site a link's text shows when it differs from where the link goes (a deceptive
 * link the reader checks first); null when the text is no address or names the same site. */
export function shownOtherSite(url: URL, text: string): string | null {
  const shown = text.trim();
  if (!ADDRESS_TEXT.test(shown)) return null;
  const target = mailWebUrl(/^https?:\/\//i.test(shown) ? shown : `https://${shown}`);
  return target && site(target) !== site(url) ? site(target) : null;
}

/** The reader's review page for a deceptive link; the fragment never reaches a server. */
export const linkCheckPath = (url: URL, shown: string) =>
  `/link#${new URLSearchParams({ url: url.href, shown })}`;
