import { useComputed, useSignal } from "@preact/signals";
import { Show } from "@preact/signals/utils";
import { useEffect, useRef } from "preact/hooks";
import type { Mail } from "../../core/contracts/mail.ts";
import { linkCheckPath } from "../../core/mail-html-policy.ts";
import { splitQuotedReply } from "../../core/mail-quote.ts";
import { splitSignature, textBlocks, type TextRun } from "../../core/mail-text.ts";
import { adaptMailFrame, floatMailCard, toneMailCard } from "../lib/mail-frame-theme.ts";
import { hideTrailingQuote } from "../lib/mail-quotes.ts";

type Mode = "pending" | "html" | "text";
type Images = "none" | "blocked" | "shown";

const LOAD_TIMEOUT_MS = 8000;
const MAX_BODY_GROWTH = 3;
/** How far the opened newsletter may grow to fill a wide reading column (AF-106). */
const MAX_FILL_SCALE = 1.25;

/**
 * Lets a fixed-width layout (a 600px newsletter table) flow to a narrower frame: tables,
 * cells and blocks declared wider than the frame take its width, images shrink with them.
 * Text then wraps at a readable size instead of the whole page scaling down.
 */
function reflow(doc: Document, width: number) {
  for (const element of doc.body.querySelectorAll<HTMLElement>("table, td, th, div, img, center")) {
    const declared = Math.max(
      Number.parseInt(element.getAttribute("width") ?? "", 10) || 0,
      Number.parseInt(element.style.width, 10) || 0,
      Number.parseInt(element.style.minWidth, 10) || 0,
    );
    if (declared <= width) continue;
    const image = element.tagName === "IMG";
    element.style.setProperty(
      "width",
      image || element.tagName === "TABLE" ? "100%" : "auto",
      "important",
    );
    element.style.setProperty("min-width", "0", "important");
    element.style.setProperty("max-width", "100%", "important");
    if (image) element.style.setProperty("height", "auto", "important");
  }
}

/**
 * Fits mail laid out wider than the reader: first by letting its layout flow to the
 * frame's width, then by scaling what still overflows, no smaller than half size.
 * Mail that `fits` the column at its own width is only grown by `scale` (AF-106).
 * Returns the content height. The body's
 * content is measured, not the root or the body's box: the root never reports
 * less than the frame's current height, and a body sized to the frame
 * (height:100%) would grow with every resize.
 */
function fitToFrame(doc: Document, scale = 1, fits = false) {
  const root = doc.documentElement;
  root.style.zoom = scale > 1 ? String(scale) : "";
  if (fits) return contentHeight(doc, scale);
  if (root.scrollWidth > root.clientWidth * 1.01 && !root.dataset.senloReflowed) {
    root.dataset.senloReflowed = "1";
    reflow(doc, root.clientWidth);
  }
  const overflow = root.scrollWidth / Math.max(root.clientWidth, 1);
  const zoom = overflow > 1.01 ? Math.max(1 / overflow, 0.5) : 1;
  if (zoom < 1) root.style.zoom = String(zoom);
  return contentHeight(doc, zoom);
}

/** The height of the body's content at the document's zoom, with the body's own space below. */
function contentHeight(doc: Document, zoom: number) {
  const body = doc.body;
  const style = doc.defaultView?.getComputedStyle(body);
  const px = (value?: string) => parseFloat(value ?? "") || 0;
  const range = doc.createRange();
  range.selectNodeContents(body);
  const content = range.getBoundingClientRect();
  const bottom = content.height
    ? content.bottom
    : body.getBoundingClientRect().top + px(style?.paddingTop) * zoom;
  const below = px(style?.paddingBottom) + px(style?.borderBottomWidth) + px(style?.marginBottom);
  return Math.ceil(bottom + below * zoom);
}

/**
 * The widest the frame may be: its CSS max-width (often `min(560px, 88%)`) resolved
 * against its column. An earlier turn capped at 560px must not count the column's
 * full width as room, or it skips the reflow and scrolls sideways inside its frame.
 * The frame is stretched for one synchronous read and restored before any paint.
 */
function maxFrameWidth(element: HTMLElement) {
  const max = getComputedStyle(element).maxWidth;
  if (max === "none") return Infinity;
  if (max.endsWith("px") && !max.includes("(")) return parseFloat(max);
  const width = element.style.getPropertyValue("width");
  const priority = element.style.getPropertyPriority("width");
  element.style.setProperty("width", "100000px", "important");
  const cap = element.getBoundingClientRect().width;
  element.style.setProperty("width", width, priority);
  return cap;
}

/** The frame's width for designed mail shown at its own width, grown by `scale`. */
function frameWidth(natural: number, scale: number) {
  return `${Math.ceil(natural * scale)}px`;
}

function Runs({ runs }: { runs: TextRun[] }) {
  return (
    <>
      {runs.map((run, index) => {
        const content = run.strong ? <strong key={index}>{run.text}</strong> : run.text;
        if (!run.href) return content;
        return (
          <a
            key={index}
            href={run.shown ? linkCheckPath(new URL(run.href), run.shown) : run.href}
            title={run.href}
            target="_blank"
            rel="noopener noreferrer"
            referrerpolicy="no-referrer"
          >
            {content}
          </a>
        );
      })}
    </>
  );
}

/** Plain mail text with its light Markdown shown as bold text, links, headings and
 * dividers (core/mail-text.ts). Links open in a new tab; one whose text names another
 * site goes through the link check first, like links in HTML mail. Headings sit below
 * the subject's level in the page outline. */
function MailText({ text }: { text: string }) {
  return (
    <>
      {textBlocks(text).map((block, index) => {
        if (block.kind === "rule") return <hr key={index} class="email-rule" />;
        if (block.kind === "text")
          return (
            <p key={index} class="email-paragraph">
              <Runs runs={block.runs} />
            </p>
          );
        const Heading = (["h3", "h4", "h5"] as const)[block.level - 1]!;
        return (
          <Heading key={index} class={`email-heading is-level-${block.level}`}>
            <Runs runs={block.runs} />
          </Heading>
        );
      })}
    </>
  );
}

/** The signature under plain mail, set apart from the message the way the sent HTML
 * part shows it: no `--` line, the sender's logo beside the text when one was sent. */
function MailSignature({ text, logo }: { text: string; logo?: string | null }) {
  return (
    <div class="email-signature" role="group" aria-label="Signature">
      {logo ? (
        <iframe
          key={logo}
          class="signature-logo-preview"
          title="Signature logo"
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          src={`/signature-logo-preview.html#${encodeURIComponent(logo)}`}
          width={64}
          height={64}
        />
      ) : null}
      <div class="email-signature-text">
        <MailText text={text} />
      </div>
    </div>
  );
}

/** Reads the message's own HTML in a sandboxed frame; plain text otherwise.
 * Earlier mail quoted at the end is hidden behind a quiet "•••" pill: the
 * conversation already shows it as its own message. */
export function MailBody({ message }: { message: Mail }) {
  const mode = useSignal<Mode>(message.hasOriginal ? "pending" : "text");
  const height = useSignal(0);
  // Simple mail in a chat wears the bubble (lib/mail-frame-theme.ts) and hugs its text.
  const adapted = useSignal(false);
  const fitWidth = useSignal(0);
  // Designed mail narrower than the column is shown at its own width, without a surround.
  const naturalWidth = useSignal(0);
  // The opened newsletter grows by this much to fill a wide column, its layout unchanged.
  const fillScale = useSignal(1);
  // A designed card on a plain page floats on the reader (lib/mail-frame-theme.ts).
  const floating = useSignal(false);
  // A floating card in the dark theme takes dark neutrals (lib/mail-frame-theme.ts).
  const toned = useSignal(false);
  const unadapt = useRef<(() => void) | null>(null);
  const untone = useRef<(() => void) | null>(null);
  const images = useSignal<Images>("none");
  const showImages = useSignal(false);
  const frame = useRef<HTMLIFrameElement>(null);
  const unwatch = useRef<(() => void) | null>(null);
  const remeasure = useRef<(() => void) | null>(null);
  const split = splitQuotedReply(message.text);
  const signed = splitSignature(split.reply);
  // The frame's hidden quote, switched back on by the pill.
  const frameQuote = useRef<((visible: boolean) => void) | null>(null);
  const htmlQuote = useSignal(false);
  const quoteShown = useSignal(false);
  const hasQuote = useComputed(() =>
    mode.value === "html" ? htmlQuote.value : mode.value === "text" && Boolean(split.quote),
  );
  function toggleQuote() {
    quoteShown.value = !quoteShown.peek();
    frameQuote.current?.(quoteShown.peek());
    // The frame's height follows its document; measure it again now.
    if (mode.peek() === "html") remeasure.current?.();
  }
  useEffect(() => {
    if (mode.peek() !== "pending") return;
    const timer = setTimeout(() => {
      if (mode.peek() === "pending") mode.value = "text";
    }, LOAD_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [mode]);
  useEffect(
    () => () => {
      unwatch.current?.();
      unadapt.current?.();
      untone.current?.();
    },
    [],
  );

  /**
   * Sizes the frame to its document and keeps it sized: a ResizeObserver
   * follows the content (late images, fonts) and the frame's width (sidebar,
   * composer, window), and image loads inside the frame re-measure. The frame
   * runs no script; these callbacks belong to the reader. At most one
   * measurement runs per animation frame.
   */
  function watch(element: HTMLIFrameElement, doc: Document) {
    unwatch.current?.();
    let pending = 0,
      width = element.clientWidth,
      // Only the body changed since the last measurement.
      bodyOnly = true,
      growth = 0;
    const measure = () => {
      pending = 0;
      if (!doc.body || mode.peek() !== "html") return;
      if (adapted.peek()) {
        // A bubble is as wide as its longest line, up to the bubble's measure (CSS).
        doc.body.style.width = "max-content";
        fitWidth.value = Math.ceil(doc.body.getBoundingClientRect().width) + 1;
        doc.body.style.width = "";
      } else if (!doc.documentElement.dataset.senloReflowed) {
        // A designed page as wide as it was laid out: its widest line plus the body's margins.
        const body = doc.body;
        const style = doc.defaultView!.getComputedStyle(body);
        doc.documentElement.style.zoom = "";
        body.style.width = "max-content";
        const natural = Math.ceil(
          body.getBoundingClientRect().width +
            parseFloat(style.marginLeft) +
            parseFloat(style.marginRight),
        );
        body.style.width = "";
        const parent = element.parentElement;
        const box = parent ? getComputedStyle(parent) : null;
        const own = getComputedStyle(element);
        const room = parent
          ? Math.min(
              parent.clientWidth -
                parseFloat(box!.paddingLeft) -
                parseFloat(box!.paddingRight) -
                parseFloat(own.marginLeft) -
                parseFloat(own.marginRight),
              maxFrameWidth(element),
            )
          : 0;
        naturalWidth.value = natural > 0 && natural < room - 24 ? natural : 0;
        // The message you opened fills a wide column by growing as a whole (AF-106): a
        // 600px newsletter on a wide reader reads larger instead of between empty sides.
        // Earlier turns and your own mail keep their own size.
        const opened = Boolean(
          parent?.matches(".message-article:not(.stream-mine, .stream-draft)"),
        );
        const fill = opened && naturalWidth.peek() ? Math.min(room / natural, MAX_FILL_SCALE) : 1;
        fillScale.value = fill >= 1.05 ? Math.floor(fill * 100) / 100 : 1;
      }
      // Mail that fits the column at its own width is never reflowed, even while the frame
      // is still narrower than the width it is about to take.
      const next = fitToFrame(
        doc,
        adapted.peek() ? 1 : fillScale.peek(),
        !adapted.peek() && naturalWidth.peek() > 0,
      );
      // A body sized to the frame (height:100%) grows with every resize; stop
      // following growth that nothing but the body's own resize explains.
      if (bodyOnly && next > height.peek()) {
        if (++growth > MAX_BODY_GROWTH) return;
      } else growth = 0;
      bodyOnly = true;
      height.value = next;
    };
    const schedule = (fromBody = false) => {
      if (!fromBody) bodyOnly = false;
      pending ||= requestAnimationFrame(measure);
    };
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.target !== element) schedule(true);
        // The frame's own height follows the measurement; only its width is news.
        else if (element.clientWidth !== width) {
          width = element.clientWidth;
          schedule();
        }
      }
    });
    const loadedResource = () => schedule();
    observer.observe(doc.body);
    observer.observe(element);
    doc.addEventListener("load", loadedResource, true);
    void doc.fonts?.ready.then(loadedResource);
    bodyOnly = false;
    measure();
    remeasure.current = loadedResource;
    unwatch.current = () => {
      remeasure.current = null;
      observer.disconnect();
      cancelAnimationFrame(pending);
      doc.removeEventListener("load", loadedResource, true);
    };
  }

  function loaded() {
    let doc: Document | null = null;
    try {
      doc = frame.current?.contentDocument ?? null;
    } catch {
      // A refused or failed document is not same-origin; read the text instead.
    }
    if (doc?.querySelector('meta[name="senlo-body"]')?.getAttribute("content") !== "html") {
      mode.value = "text";
      return;
    }
    const remote = doc.querySelector('meta[name="senlo-remote"]')?.getAttribute("content");
    images.value = remote === "blocked" || remote === "shown" ? remote : "none";
    // A reload (Show images) is a new document: hide its quote again unless shown.
    frameQuote.current = hideTrailingQuote(doc);
    htmlQuote.value = Boolean(frameQuote.current);
    if (quoteShown.peek()) frameQuote.current?.(true);
    mode.value = "html";
    unadapt.current?.();
    unadapt.current = frame.current
      ? adaptMailFrame(frame.current, doc, () => remeasure.current?.())
      : null;
    adapted.value = Boolean(unadapt.current);
    floating.value = !adapted.value && floatMailCard(doc);
    untone.current?.();
    toned.value = false;
    untone.current = floating.value
      ? toneMailCard(frame.current!, doc, (on) => (toned.value = on))
      : null;
    // Designed mail widens its column once it is no longer busy (style.css, AF-106). Preact
    // re-renders after watch() measures, so clear the flag now: the first measurement
    // must see the widened room, or a fixed-width newsletter is reflowed to 560px.
    if (frame.current && !adapted.value) frame.current.setAttribute("aria-busy", "false");
    // Each load (first open, then Show images) is a new document to follow.
    if (frame.current) watch(frame.current, doc);
  }

  // Show images reloads this one message with a policy that allows HTTPS images.
  const src = useComputed(
    () =>
      `/api/mail/${encodeURIComponent(message.id)}/html${showImages.value ? "?images=show" : ""}`,
  );

  return (
    <>
      <Show when={() => mode.value === "text"}>
        <div class="email-body">
          <MailText text={signed ? signed.body : split.reply} />
          {signed ? (
            <MailSignature text={signed.signature} logo={message.signatureLogoUrl} />
          ) : null}
          <Show when={quoteShown}>
            <MailText text={split.quote} />
          </Show>
        </div>
      </Show>
      <Show when={() => mode.value !== "text"}>
        <Show when={() => mode.value === "html" && images.value === "blocked"}>
          <p class="email-images">
            <span>Images are hidden. Showing them tells the sender you opened this.</span>
            <button type="button" class="quiet-button" onClick={() => (showImages.value = true)}>
              Show images
            </button>
          </p>
        </Show>
        <iframe
          ref={frame}
          class={`email-frame ${adapted.value ? "is-adapted" : naturalWidth.value ? "is-natural" : ""} ${floating.value ? "is-floating" : ""} ${toned.value ? "is-toned" : ""}`}
          title={`Message: ${message.subject}`}
          src={src}
          sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
          referrerpolicy="no-referrer"
          aria-busy={mode.value === "pending"}
          style={{
            height: height.value ? `${height.value}px` : "0",
            width:
              adapted.value && fitWidth.value
                ? `${fitWidth.value}px`
                : naturalWidth.value
                  ? frameWidth(naturalWidth.value, fillScale.value)
                  : undefined,
          }}
          onLoad={loaded}
          onError={() => (mode.value = "text")}
        />
      </Show>
      <Show when={hasQuote}>
        <button
          type="button"
          class="quote-toggle"
          aria-label={quoteShown.value ? "Hide quoted text" : "Show quoted text"}
          aria-expanded={quoteShown.value}
          title={quoteShown.value ? "Hide quoted text" : "Show quoted text"}
          onClick={toggleQuote}
        >
          <span aria-hidden="true">
            •••{" "}
            <span class="quote-toggle-label">
              {quoteShown.value ? "Hide quote" : "Quoted text"}
            </span>
          </span>
        </button>
      </Show>
    </>
  );
}
