/*
 * The Expo reader shows the Worker's mail HTML document (`mailHtmlDocument`)
 * in a native web view with JavaScript off. A browser frames the document's URL,
 * so the response's Content-Security-Policy header guards it; the native view
 * renders the text, so the same policy travels inside the document. Links never
 * navigate the view: the reader opens them outside the app.
 */
import { MAIL_LINK_CODE_UNITS, mailWebUrl } from "./mail-html-policy.ts";

/** Stands in for the web app's relative `/link#…` review page; `.invalid` never resolves. */
export const LINK_CHECK_URL = "https://link-check.invalid/link";

export type ReaderDocument =
  | { body: "text" }
  | { body: "html"; remote: "none" | "blocked" | "shown"; html: string };

const meta = (html: string, name: string) =>
  new RegExp(`<meta name="${name}" content="([a-z]+)">`).exec(html.slice(0, 1024))?.[1];

/** Quote wrappers hidden when the plain text ends with a quote (web: `hideTrailingQuote`).
 * One rule each, so a selector a web view does not know drops only itself. */
const QUOTE_RULES = [
  ".gmail_quote_container:last-child:not(:first-child)",
  ".gmail_quote:last-child:not(:first-child)",
  ".protonmail_quote:last-child:not(:first-child)",
  ".yahoo_quoted:last-child:not(:first-child)",
  'blockquote[type="cite"]:last-child:not(:first-child)',
  '.moz-cite-prefix:has(+ blockquote[type="cite"]:last-child)',
  "#appendonsend:not(:first-child), #appendonsend ~ *",
  "#divRplyFwdMsg:not(:first-child), #divRplyFwdMsg ~ *",
  "hr:has(+ #divRplyFwdMsg)",
]
  .map((selector) => `${selector}{display:none!important}`)
  .join("");

/**
 * Prepares the Worker's reader document for a native view: the reader policy
 * as a meta tag (remote HTTPS images only once shown), link review through
 * `LINK_CHECK_URL`, and optionally the trailing quote hidden.
 */
export function readerDocument(
  source: string,
  options: { imagesShown: boolean; hideQuote: boolean },
): ReaderDocument {
  if (meta(source, "senlo-body") !== "html") return { body: "text" };
  const found = meta(source, "senlo-remote");
  const remote = found === "blocked" || found === "shown" ? found : "none";
  const images = options.imagesShown && remote === "shown" ? "data: https:" : "data:";
  const head =
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src ${images}; font-src data:; base-uri 'none'; form-action 'none'">` +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    // The Worker sends this as a header; a native view gets the document only.
    '<meta http-equiv="x-dns-prefetch-control" content="off">' +
    (options.hideQuote ? `<style>${QUOTE_RULES}</style>` : "");
  const doctype = /^<!doctype html>/i.exec(source)?.[0] ?? "";
  const html = (doctype + head + source.slice(doctype.length)).replaceAll(
    ' href="/link#',
    ` href="${LINK_CHECK_URL}#`,
  );
  return { body: "html", remote, html };
}

function fragmentParams(fragment: string) {
  const params = new Map<string, string>();
  for (const pair of fragment.split("&")) {
    const at = pair.indexOf("=");
    if (at < 1) continue;
    try {
      const decode = (part: string) => decodeURIComponent(part.replace(/\+/g, " "));
      params.set(decode(pair.slice(0, at)), decode(pair.slice(at + 1)));
    } catch {
      /* A malformed pair is skipped. */
    }
  }
  return params;
}

export type ReaderLink =
  | { kind: "open"; url: string }
  | { kind: "check"; url: string; host: string; shown: string };

/** What tapping a link in the native reader may do; null leaves it inert. */
export function readerLink(url: string): ReaderLink | null {
  if (url.length > MAIL_LINK_CODE_UNITS * 4) return null;
  if (url.startsWith(`${LINK_CHECK_URL}#`)) {
    const params = fragmentParams(url.slice(LINK_CHECK_URL.length + 1));
    const target = mailWebUrl(params.get("url") ?? "");
    if (!target) return null;
    return {
      kind: "check",
      url: target.href,
      host: target.hostname,
      shown: params.get("shown") ?? "",
    };
  }
  if (/^(mailto|tel):/i.test(url))
    return url.length <= MAIL_LINK_CODE_UNITS ? { kind: "open", url } : null;
  const target = mailWebUrl(url);
  return target ? { kind: "open", url: target.href } : null;
}
