import { QUOTE_ATTRIBUTION } from "../../core/mail-quote.ts";

// Quote wrappers in document order; the first trailing one holds the history.
const QUOTES = [
  ".gmail_quote_container",
  ".gmail_quote",
  ".protonmail_quote",
  ".yahoo_quoted",
  "#appendonsend",
  "#divRplyFwdMsg",
  'blockquote[type="cite"]',
].join(",");
// Outlook marks where history starts; the quoted mail follows as siblings.
const OUTLOOK = "#appendonsend, #divRplyFwdMsg";

// Never shown: Cloudflare's edge appends its own <script>s to the document in production.
const UNRENDERED = "script, style, template, noscript";
// Frame nodes come from another realm, so check node types rather than instanceof.
const meaningful = (node: Node) =>
  node.nodeType === 1 && (node as Element).matches(UNRENDERED)
    ? false
    : Boolean(node.textContent?.trim()) ||
      (node.nodeType === 1 &&
        ((node as Element).matches("img") || Boolean((node as Element).querySelector("img"))));

function trailing(last: Node, body: HTMLElement) {
  for (let node: Node | null = last; node && node !== body; node = node.parentNode)
    for (let next = node.nextSibling; next; next = next.nextSibling)
      if (meaningful(next)) return false;
  return true;
}

function quoteRange(quote: Element) {
  const range: Element[] = [quote];
  if (quote.matches(OUTLOOK)) {
    if (quote.previousElementSibling?.matches("hr")) range.unshift(quote.previousElementSibling);
    for (let next = quote.nextElementSibling; next; next = next.nextElementSibling)
      range.push(next);
    return range;
  }
  // Apple Mail and Thunderbird put "On … wrote:" just before the blockquote.
  const before = quote.previousElementSibling;
  const said = before?.textContent?.replace(/\s+/g, " ").trim() ?? "";
  if (before && (before.matches(".moz-cite-prefix") || QUOTE_ATTRIBUTION.test(said)))
    range.unshift(before);
  return range;
}

/** Finds the earlier mail quoted at the end of a rendered reply and hides it,
 * unless the message would be empty without it. Returns a switch that shows
 * or hides that quote again, or null when nothing was hidden. */
export function hideTrailingQuote(doc: Document): ((visible: boolean) => void) | null {
  const body = doc.body;
  if (!body) return null;
  for (const quote of body.querySelectorAll(QUOTES)) {
    const range = quoteRange(quote) as HTMLElement[];
    if (!trailing(range.at(-1)!, body)) continue;
    // The sender's own inline display comes back when the quote is shown.
    const own = range.map((element) => element.style.display);
    const show = (visible: boolean) =>
      range.forEach((element, at) => (element.style.display = visible ? own[at]! : "none"));
    show(false);
    const images = [...doc.images].some((image) => !range.some((el) => el.contains(image)));
    if (!body.innerText.trim() && !images) {
      show(true);
      return null;
    }
    return show;
  }
  return null;
}
