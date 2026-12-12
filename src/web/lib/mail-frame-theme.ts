import interTightUrl from "../fonts/inter-tight-latin-wght-normal.woff2?url";

/*
 * Simple HTML mail in a chat reads as a bubble, not a sheet of paper (DESIGN.md
 * "Conversation layout"). Mail with no design of its own (Gmail, Outlook and Apple Mail
 * replies: text, links, a small table or a signature) takes the bubble's colours and type.
 * Anything that paints its own backgrounds or lays out a wide page keeps its paper.
 */

const STYLE_ID = "senlo-bubble";
// A layout table or image this wide is a designed page, not a written note.
const WIDE = 480;
// A painted box this small (a logo square, a badge) is a tile in a note; it keeps its colours.
const TILE = 120;
const TILE_ATTRIBUTE = "data-senlo-tile";
const PLAIN_BACKGROUND =
  /^(transparent|none|initial|inherit|white|#fff|#ffffff|rgba?\(255, ?255, ?255(, ?1)?\))$/i;

function widthOf(element: Element) {
  const attribute = Number.parseInt(element.getAttribute("width") ?? "", 10);
  const inline = /(?:^|;)\s*(?:min-)?width\s*:\s*(\d+)px/i.exec(
    element.getAttribute("style") ?? "",
  );
  return Math.max(Number.isFinite(attribute) ? attribute : 0, inline ? Number(inline[1]) : 0);
}

function paintsBackground(element: Element) {
  if (element.hasAttribute("bgcolor") || element.hasAttribute("background")) return true;
  const style = (element as HTMLElement).style;
  if (!style) return false;
  if (style.backgroundImage && style.backgroundImage !== "none") return true;
  const color = style.backgroundColor.trim();
  return Boolean(color) && !PLAIN_BACKGROUND.test(color);
}

/**
 * The painted boxes of a mail with no design of its own, or null when it has one: a
 * stylesheet background, a painted box larger than a tile, or a page-wide table or image.
 * A tile (a signature's logo square, a badge) is part of a note. Content the reader has
 * hidden, such as the folded quote of an earlier designed mail, does not count.
 */
function simpleMailTiles(doc: Document): Element[] | null {
  const body = doc.body;
  if (!body || paintsBackground(body) || paintsBackground(doc.documentElement)) return null;
  // The reader's own page style (`data-senlo`) and this bubble style are not the sender's.
  for (const sheet of doc.querySelectorAll(
    `style:not([data-senlo], #${STYLE_ID}, #${FLOAT_ID}, #${TONE_ID})`,
  ))
    if (/background/i.test(sheet.textContent ?? "")) return null;
  // A frame without layout cannot tell hidden or small boxes apart: anything painted counts.
  const laidOut = body.getClientRects().length > 0;
  const tiles: Element[] = [];
  for (const element of body.querySelectorAll("*")) {
    if (laidOut && !element.getClientRects().length) continue;
    if (element.matches("table, img") && widthOf(element) >= WIDE) return null;
    if (!paintsBackground(element)) continue;
    const box = element.getBoundingClientRect();
    if (!laidOut || box.width > TILE || box.height > TILE) return null;
    tiles.push(element);
  }
  return tiles;
}

let fontData: Promise<ArrayBuffer | null> | null = null;
/** The app's body face, handed to the frame as data: its policy loads no font files. */
function bodyFont() {
  fontData ??= fetch(interTightUrl)
    .then((response) => (response.ok ? response.arrayBuffer() : null))
    .catch(() => null);
  return fontData;
}

async function addBodyFont(doc: Document) {
  const view = doc.defaultView as (Window & typeof globalThis) | null;
  if (!view?.FontFace || [...doc.fonts].some((face) => face.family === '"Inter Tight"')) return;
  const data = await bodyFont();
  if (!data || !doc.defaultView) return;
  try {
    const face = new view.FontFace("Inter Tight", data.slice(0), { weight: "100 900" });
    await face.load();
    doc.fonts.add(face);
  } catch {
    // The system face reads fine; the bubble only loses the app's own type.
  }
}

const FLOAT_ID = "senlo-float";

function rgbOf(color: string) {
  const parts = /rgba?\(([^)]+)\)/
    .exec(color)?.[1]
    ?.split(/[,\s/]+/)
    .filter(Boolean)
    .map(Number);
  return parts && parts.length >= 3 ? parts : null;
}

/** A gutter colour the reader may replace: none, or a light grey or white. */
function plainGutter(view: Window, element: Element) {
  const style = view.getComputedStyle(element);
  if (style.backgroundImage && style.backgroundImage !== "none") return false;
  const rgb = rgbOf(style.backgroundColor);
  if (!rgb) return true;
  const [r, g, b, alpha = 1] = rgb as [number, number, number, number?];
  if (alpha === 0) return true;
  return Math.min(r, g, b) >= 200 && Math.max(r, g, b) - Math.min(r, g, b) <= 16;
}

/**
 * Designed mail laid out as a card (a 300–900px table with its own background) on a plain
 * light page: the page around the card takes the reader's colour, so in the dark theme
 * only the sender's design is light. Returns false, changing nothing, when any visible
 * text sits outside the cards or the page around them is coloured or an image.
 */
export function floatMailCard(doc: Document) {
  const view = doc.defaultView;
  const body = doc.body;
  if (!view || !body) return false;
  const cards = [...body.querySelectorAll("table")].filter((table) => {
    const width = widthOf(table);
    return (
      width >= 300 &&
      width <= 900 &&
      !table.parentElement?.closest("table") &&
      (table.hasAttribute("bgcolor") || !plainGutter(view, table) || paintsWhite(table))
    );
  });
  if (!cards.length) return false;
  const walker = doc.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (!node.textContent?.trim() || cards.some((card) => card.contains(node))) continue;
    const parent = node.parentElement;
    // Preheaders hide themselves; only text a reader would see counts.
    if (!parent || !parent.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }))
      continue;
    if (parseFloat(view.getComputedStyle(parent).fontSize) < 2) continue;
    return false;
  }
  const gutters = new Set<Element>([doc.documentElement, body]);
  for (const card of cards)
    for (
      let element = card.parentElement;
      element && element !== body;
      element = element.parentElement
    )
      gutters.add(element);
  if (![...gutters].every((element) => plainGutter(view, element))) return false;
  for (const element of gutters)
    if (element !== doc.documentElement && element !== body)
      (element as HTMLElement).style.setProperty("background", "transparent", "important");
  const style = doc.createElement("style");
  style.id = FLOAT_ID;
  style.textContent =
    "html,body{background:transparent!important}body{margin:0!important;padding:0!important}";
  (doc.head ?? doc.documentElement).append(style);
  return true;
}

const TONE_ID = "senlo-tone";
// A transparent image (a dark logo on nothing) could vanish on a darkened card.
const TRANSPARENT_IMAGE = /\.(png|gif|svg)(\?|#|$)|^data:image\/(png|gif|svg)/i;

function spreadOf([r, g, b]: number[]) {
  return Math.max(r!, g!, b!) - Math.min(r!, g!, b!);
}

/**
 * In the dark theme a floating card's neutral page takes dark colours: light grey or white
 * backgrounds turn to the reader's card surface and grey or black text to its inks. Colours
 * the sender chose (a blue header, a red price, photos) stay; saturated links lighten so
 * they keep their contrast. Cards with images that may be transparent keep their light
 * page. Returns a stop function, or null when the card keeps its own colours.
 */
export function toneMailCard(
  frame: HTMLIFrameElement,
  doc: Document,
  toned: (on: boolean) => void,
) {
  const view = doc.defaultView;
  if (!view || !doc.body) return null;
  if ([...doc.images].some((image) => TRANSPARENT_IMAGE.test(image.getAttribute("src") ?? "")))
    return null;
  const links = new Map<string, number>();
  const linkRules: string[] = [];
  const paints = new Map<string, number>();
  const paintRules: string[] = [];
  for (const element of doc.body.querySelectorAll<HTMLElement>("*")) {
    const style = view.getComputedStyle(element);
    const background = rgbOf(style.backgroundColor);
    if (background && (background[3] ?? 1) > 0) {
      if (Math.min(...background.slice(0, 3)) >= 200 && spreadOf(background) <= 16)
        element.dataset.senloBg = "";
      else if (spreadOf(background) > 40) {
        // A saturated block (a masthead, a button) keeps its hue a step darker.
        const key = style.backgroundColor;
        if (!paints.has(key)) {
          paints.set(key, paints.size);
          paintRules.push(
            `[data-senlo-paint="${paints.size - 1}"]{background-color:color-mix(in srgb,${key} 54%,#05070d)!important}`,
          );
        }
        element.dataset.senloPaint = String(paints.get(key));
      }
    }
    const ink = rgbOf(style.color);
    if (!ink) continue;
    if (spreadOf(ink) <= 24) {
      const light = Math.max(...ink.slice(0, 3));
      if (light <= 110) element.dataset.senloInk = "";
      else if (light <= 200) element.dataset.senloMuted = "";
    } else if (element.closest("a")) {
      const key = style.color;
      if (!links.has(key)) {
        links.set(key, links.size);
        linkRules.push(
          `[data-senlo-link="${links.size - 1}"]{color:color-mix(in srgb,${key} 55%,#fff)!important}`,
        );
      }
      element.dataset.senloLink = String(links.get(key));
    }
  }
  // Chat view sets the card on the bubble's surface; page view on the reader itself. The
  // view can change under a loaded frame, so the surface is read on every pass.
  const css = (surface: string) =>
    [
      // Light text on dark reads heavier without greyscale smoothing.
      "body{-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale}",
      `[data-senlo-bg]{background-color:${surface}!important}`,
      "[data-senlo-ink]{color:#e8edf5!important}",
      "[data-senlo-muted]{color:#a3adc0!important}",
      "[data-senlo-bg] [style*=border],[data-senlo-bg]{border-color:#2b3a55!important}",
      ...linkRules,
      ...paintRules,
    ].join("");
  let style = doc.getElementById(TONE_ID);
  if (!style) {
    style = doc.createElement("style");
    style.id = TONE_ID;
    (doc.head ?? doc.documentElement).append(style);
  }
  const apply = () => {
    const dark = document.documentElement.dataset.theme !== "light";
    const surface =
      getComputedStyle(frame).getPropertyValue("--frame-tone-surface").trim() || "#161d2b";
    style!.textContent = dark ? css(surface) : "";
    toned(dark);
  };
  apply();
  const observer = new MutationObserver(apply);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  const article = frame.closest(".message-article");
  if (article) observer.observe(article, { attributes: true, attributeFilter: ["class"] });
  return () => observer.disconnect();
}

function paintsWhite(element: Element) {
  const color = (element as HTMLElement).style?.backgroundColor?.trim();
  return (
    Boolean(color) &&
    PLAIN_BACKGROUND.test(color) &&
    !/transparent|none|initial|inherit/i.test(color)
  );
}

const SIGNATURE_ATTRIBUTE = "data-senlo-signature";
// The usenet signature delimiter (RFC 3676 §4.3) on a line of its own; editors that trim
// trailing spaces leave `--`, HTML editors often write the space as `&nbsp;`.
const DELIMITER = /^[\s\u00a0]*--[\s\u00a0]*$/;
const isElement = (node: Node | null): node is Element => node?.nodeType === 1;
const isBreak = (node: Node | null) => isElement(node) && node.localName === "br";
const isBlank = (node: Node) =>
  !node.textContent?.trim() &&
  !(isElement(node) && (node.matches("img") || node.querySelector("img")));
const isQuote = (node: Node) =>
  isElement(node) &&
  (node.matches("blockquote, .gmail_quote, .gmail_quote_container") ||
    (node as HTMLElement).style?.display === "none");

/** The sibling next to a node in one direction, skipping whitespace-only text. */
function neighbour(node: Node, forward: boolean) {
  let next = forward ? node.nextSibling : node.previousSibling;
  while (next && next.nodeType === 3 && !next.textContent?.trim())
    next = forward ? next.nextSibling : next.previousSibling;
  return next;
}

/** True when the node is a line of its own: a break, a block edge or nothing on each side. */
function standsAlone(node: Node) {
  const view = node.ownerDocument?.defaultView;
  const edge = (other: Node | null) =>
    !other ||
    isBreak(other) ||
    (isElement(other) &&
      Boolean(view) &&
      !view!.getComputedStyle(other).display.startsWith("inline"));
  return edge(neighbour(node, false)) && edge(neighbour(node, true));
}

const insideQuote = (node: Node, body: Element) => {
  for (let at = node.parentNode; at && at !== body; at = at.parentNode)
    if (isQuote(at)) return true;
  return false;
};

/**
 * Plain text set in a `<pre>` or a pre-wrap block keeps all its lines in one text node.
 * Gives the last delimiter line in such a node a node of its own between breaks, which
 * render the same as the newlines they replace, so markSignature can find it.
 */
function isolateDelimiterLines(doc: Document, body: HTMLElement) {
  const view = doc.defaultView;
  if (!view) return;
  const found: Text[] = [];
  const walker = doc.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const text = walker.currentNode as Text;
    if (
      !/[\r\n]/.test(text.data) ||
      !text.data.split(/\r\n|\r|\n/).some((line) => DELIMITER.test(line))
    )
      continue;
    const parent = text.parentElement;
    if (!parent || insideQuote(text, body)) continue;
    if (!/^(pre|pre-wrap|pre-line|break-spaces)/.test(view.getComputedStyle(parent).whiteSpace))
      continue;
    found.push(text);
  }
  for (const text of found) {
    const lines = text.data.split(/\r\n|\r|\n/);
    const at = lines.findLastIndex((line) => DELIMITER.test(line));
    const parts: (Node | string)[] = [];
    if (at > 0) parts.push(lines.slice(0, at).join("\n"), doc.createElement("br"));
    parts.push(lines[at]!);
    if (at < lines.length - 1) parts.push(doc.createElement("br"), lines.slice(at + 1).join("\n"));
    text.replaceWith(...parts);
  }
}

/**
 * Sets the signature of a simple mail apart the way the plain-text reader shows it: the
 * `-- ` line goes and what follows it becomes a quieter block (`data-senlo-signature`).
 * Only the last delimiter outside quoted text counts. Returns true when one was marked.
 */
export function markSignature(doc: Document) {
  const body = doc.body;
  if (!body) return false;
  isolateDelimiterLines(doc, body);
  let found: { line: Node; rest: Node[] } | null = null;
  const walker = doc.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const text = walker.currentNode;
    if (!DELIMITER.test(text.textContent ?? "")) continue;
    if (insideQuote(text, body)) continue;
    // Gmail wraps the line in a span, Outlook and Apple Mail in a div of its own.
    let line: Node = text;
    while (
      line.parentNode &&
      line.parentNode !== body &&
      line.parentNode.textContent?.trim() === text.textContent?.trim()
    )
      line = line.parentNode;
    if (!standsAlone(line)) continue;
    const rest: Node[] = [];
    let next = line.nextSibling;
    if (next && isBreak(neighbour(line, true))) next = neighbour(line, true)!.nextSibling;
    for (; next && !isQuote(next); next = next.nextSibling) rest.push(next);
    if (rest.every(isBlank)) continue;
    found = { line, rest };
  }
  if (!found) return false;
  const { line, rest } = found;
  const parent = line.parentNode!;
  // The blank lines that led up to the delimiter: the block's margin replaces them.
  let before = line.previousSibling;
  while (before && (isBreak(before) || isBlank(before))) {
    const previous = before.previousSibling;
    before.remove();
    before = previous;
  }
  // Preformatted text ends its last line with a newline that would add another blank line.
  if (before?.nodeType === 3) before.textContent = before.textContent!.replace(/\s+$/, "");
  for (let after = line.nextSibling; after && after !== rest[0];) {
    const next = after.nextSibling;
    after.remove();
    after = next;
  }
  const signature = doc.createElement("div");
  signature.setAttribute(SIGNATURE_ATTRIBUTE, "");
  signature.setAttribute("role", "group");
  signature.setAttribute("aria-label", "Signature");
  parent.insertBefore(signature, line);
  line.parentNode!.removeChild(line);
  signature.append(...rest);
  // Leading breaks inside the block would only push the signature down.
  while (signature.firstChild && (isBreak(signature.firstChild) || isBlank(signature.firstChild)))
    signature.firstChild.remove();
  return true;
}

/** Bubble colours for the frame, read from the reader's tokens on the frame element. */
function bubbleCss(frame: HTMLElement) {
  const style = getComputedStyle(frame);
  const token = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback;
  const ink = token("--frame-ink", "#0b1220");
  const link = token("--frame-link", ink);
  const rule = token("--frame-rule", "currentColor");
  return [
    // A frame whose colour scheme differs from the page's gets an opaque backdrop;
    // matching the app's scheme lets the bubble show through.
    `:root{color-scheme:${document.documentElement.dataset.theme === "light" ? "light" : "dark"}!important}`,
    "html,body{background:transparent!important}",
    `body{margin:0!important;padding:12px 16px!important;color:${ink}!important;`,
    'font:15px/1.6 "Inter Tight",system-ui,sans-serif!important;overflow-wrap:anywhere;-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale}',
    "body :not(pre,code,kbd,samp,tt){font-family:inherit!important}",
    // Tiles keep their own colours: a logo square on its dark ground, a badge.
    `body :not([${TILE_ATTRIBUTE}],[${TILE_ATTRIBUTE}] *){color:inherit!important;background-color:transparent!important}`,
    `a,a *{color:${link}!important}`,
    "a{text-underline-offset:3px}",
    `blockquote{margin:8px 0!important;padding:0 0 0 12px!important;border-left:2px solid ${rule}!important}`,
    `hr{border:0;border-top:1px solid ${rule}}`,
    `table,td,th{border-color:${rule}!important}`,
    // A bordered table in a note reads as a quiet grid, not the browser's bevelled cells.
    'table[border]:not([border="0"]){border-collapse:collapse}',
    'table[border]:not([border="0"]) :is(td,th){padding:4px 10px}',
    // The signature under a quiet rule, smaller and softer, like plain mail's (.email-signature).
    `[${SIGNATURE_ATTRIBUTE}]{margin-top:1lh;padding-top:.75lh;border-top:1px solid color-mix(in srgb,${ink} 22%,transparent);`,
    `font-size:.9em;line-height:1.5;color:color-mix(in srgb,${ink} 78%,transparent)!important}`,
  ].join("");
}

/**
 * Gives simple mail the bubble's look and follows the app's theme while the frame is open.
 * Returns a stop function, or null when the mail keeps its own paper.
 */
export function adaptMailFrame(frame: HTMLIFrameElement, doc: Document, changed: () => void) {
  const wanted = getComputedStyle(frame).getPropertyValue("--frame-adapt").trim() === "1";
  const tiles = wanted ? simpleMailTiles(doc) : null;
  if (!tiles) return null;
  for (const tile of tiles) tile.setAttribute(TILE_ATTRIBUTE, "");
  markSignature(doc);
  const apply = () => {
    let style = doc.getElementById(STYLE_ID);
    if (!style) {
      style = doc.createElement("style");
      style.id = STYLE_ID;
      (doc.head ?? doc.documentElement).append(style);
    }
    style.textContent = bubbleCss(frame);
    changed();
  };
  apply();
  void addBodyFont(doc).then(changed);
  // The theme lives on the app's <html>; the frame's colours follow it.
  const observer = new MutationObserver(apply);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  return () => observer.disconnect();
}
