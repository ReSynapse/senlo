import { Parser } from "htmlparser2";
import { escapeAttribute, escapeText } from "entities";
import {
  MAIL_HTML_DOCUMENT_CODE_UNITS,
  MAIL_LINK_CODE_UNITS,
  linkCheckPath,
  mailWebUrl,
  shownOtherSite,
} from "../core/mail-html-policy.ts";

export const MAIL_HTML_LIMITS = Object.freeze({
  htmlCodeUnits: 2 * 1024 * 1024,
  inlineImageBytes: 2 * 1024 * 1024,
  inlineTotalBytes: 8 * 1024 * 1024,
  elementDepth: 256,
  workTokens: 100000,
});
interface InlineFile {
  contentId?: string;
  mimeType: string;
  content: ArrayBuffer | Uint8Array | string;
}
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const VOID = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
  "frame",
]);
const BLOCKED = new Set([
  "script",
  "iframe",
  "frame",
  "frameset",
  "object",
  "embed",
  "applet",
  "base",
  "meta",
  // <link rel=dns-prefetch|preconnect|prefetch|stylesheet> can reach the sender
  // outside CSP (DNS and connection hints), in both image modes.
  "link",
  // Browsers parse these as raw text (or stop parsing at plaintext) while the
  // tokenizer here sees markup, so sender text could become live tags on reparse.
  "noembed",
  "noframes",
  "noscript",
  "xmp",
  "plaintext",
  // SVG declarative animation can mutate href/target after link rewriting.
  "set",
  "animate",
  "animatecolor",
  "animatemotion",
  "animatetransform",
  "discard",
  "mpath",
]);
const NAV_ATTRIBUTES = new Set(["href", "target", "rel", "title", "ping", "download"]);
const REMOTE = /(?:https?:)?\/\//i;
/** A remote image declared at most 1×1 or hidden only reports the open, so it
 * is dropped, never fetched. Visible images stay. */
function trackingPixel(tag: string, attrs: Record<string, string>) {
  if (tag !== "img" || !REMOTE.test(attrs.src ?? "")) return false;
  const tiny = (value?: string) =>
    value !== undefined && /^\s*[01](?:\.0*)?(?:px)?\s*$/i.test(value);
  const style = (attrs.style ?? "").toLowerCase().replace(/\s+/g, "");
  const styled = (name: string) => new RegExp(`(?:^|;)${name}:[01](?:px)?(?:!important)?(?:;|$)`);
  return (
    (tiny(attrs.width) && tiny(attrs.height)) ||
    (styled("width").test(style) && styled("height").test(style)) ||
    /(?:^|;)(?:display:none|visibility:hidden)(?:!important)?(?:;|$)/.test(style)
  );
}
const local = (name: string) => name.slice(name.lastIndexOf(":") + 1).toLowerCase();
const key = (value: string) => value.trim().replace(/^<|>$/g, "").toLowerCase();
const fallback = new Error("mail_html_text_fallback");
const angle = (c: string) => (c === "<" ? "&lt;" : "&gt;");

/** Coalesce small tokens, so a two-MiB document cannot retain one object per tag. */
function chunks() {
  const parts: string[] = [];
  return {
    parts,
    add(value: string) {
      if (!value) return;
      const last = parts.length - 1;
      if (last >= 0 && parts[last]!.length + value.length <= 4096) parts[last] += value;
      else parts.push(value);
    },
  };
}

function escapedLength(value: string, attribute: boolean) {
  let length = value.length;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c === 38) length += 4; // &amp;
    else if (c === 160 || (attribute && c === 34)) length += 5;
    else if (c === 60 || c === 62) length += 3;
  }
  return length;
}

function inlineImages(files: readonly InlineFile[]) {
  const images = new Map<string, string>();
  let total = 0;
  for (const file of files) {
    if (!file.contentId || !IMAGE_TYPES.has(file.mimeType.toLowerCase())) continue;
    const bytes =
      typeof file.content === "string"
        ? new TextEncoder().encode(file.content)
        : new Uint8Array(file.content);
    if (bytes.byteLength > MAIL_HTML_LIMITS.inlineImageBytes) continue;
    if (total + bytes.byteLength > MAIL_HTML_LIMITS.inlineTotalBytes) break;
    total += bytes.byteLength;
    let binary = "";
    for (let offset = 0; offset < bytes.byteLength; offset += 0x8000)
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    images.set(key(file.contentId), `data:${file.mimeType.toLowerCase()};base64,${btoa(binary)}`);
  }
  return images;
}

/** Streaming tokenization, not regex HTML matching. CSP/sandbox remain the boundary.
 * Every emitted chunk is charged before escaping or repeated CID expansion. */
export function renderMailHtml(
  html: string,
  files: readonly InlineFile[],
  documentUrl: string,
  documentOverhead: number,
): { body: string; remote: boolean } | null {
  if (html.length > MAIL_HTML_LIMITS.htmlCodeUnits) return null;
  const output = chunks(),
    images = inlineImages(files);
  const stack: { name: string; blocked: boolean }[] = [];
  let used = documentOverhead,
    remote = false,
    tokens = 0;
  function work() {
    if (++tokens > MAIL_HTML_LIMITS.workTokens) throw fallback;
  }
  let anchor: {
    name: string;
    attrs: Record<string, string>;
    content: ReturnType<typeof chunks>;
    text: string;
  } | null = null;
  function room(length: number) {
    if (length > MAIL_HTML_DOCUMENT_CODE_UNITS - used) throw fallback;
  }
  function append(value: string) {
    room(value.length);
    used += value.length;
    (anchor?.content ?? output).add(value);
  }
  function escaped(value: string, attribute: boolean) {
    // Count first; escaping itself must never allocate an over-budget string.
    room(escapedLength(value, attribute));
    // Attribute values also escape < and >, so no value can close a raw-text
    // element in a browser's reparse and start sender markup.
    append(attribute ? escapeAttribute(value).replace(/[<>]/g, angle) : escapeText(value));
  }
  function value(text: string, attribute: boolean, style = false) {
    const cid = /cid:([^"'\s)>]+)/gi;
    let offset = 0,
      match: RegExpExecArray | null;
    const ordinary = (part: string) => (style ? append(part) : escaped(part, attribute));
    while ((match = cid.exec(text))) {
      ordinary(text.slice(offset, match.index));
      let id = match[1]!;
      try {
        id = decodeURIComponent(id);
      } catch {
        /* Keep the literal CID. */
      }
      const image = images.get(key(id));
      // Base64 data URLs have no escapable characters. Charge every occurrence,
      // even when several references share one decoded image/data URL.
      if (image) append(image);
      else ordinary(match[0]);
      offset = cid.lastIndex;
    }
    ordinary(text.slice(offset));
  }
  function open(name: string, attrs: Record<string, string>, navigation = false, text = "") {
    append(`<${name}`);
    for (const [attribute, data] of Object.entries(attrs)) {
      if (!/^[a-z_:][a-z0-9:._-]*$/i.test(attribute)) continue;
      if (navigation && NAV_ATTRIBUTES.has(local(attribute))) continue;
      if (
        ["src", "srcset", "background", "poster", "style"].includes(local(attribute)) &&
        REMOTE.test(data)
      )
        remote = true;
      append(` ${attribute}="`);
      value(data, true);
      append('"');
    }
    if (navigation) {
      const href = attrs.href ?? attrs["xlink:href"];
      if (href !== undefined && href.length <= MAIL_LINK_CODE_UNITS) {
        const url = mailWebUrl(href, documentUrl);
        let target: string | null = null;
        if (url) {
          const shown = shownOtherSite(url, text);
          // /link then drops the fragment from history.
          target = shown ? linkCheckPath(url, shown) : url.href;
          append(' href="');
          escaped(target, true);
          append('" title="');
          escaped(url.href, true);
          append('"');
        } else {
          // Native mail/phone links are supported; all active/unknown schemes
          // and malformed/oversized destinations are left non-navigable.
          try {
            const native = new URL(href);
            if (
              (native.protocol === "mailto:" || native.protocol === "tel:") &&
              native.href.length <= MAIL_LINK_CODE_UNITS
            ) {
              append(' href="');
              escaped(native.href, true);
              append('"');
            }
          } catch {
            /* No href. */
          }
        }
      }
      // Applies even when href is missing/refused, including namespaced attrs.
      append(' target="_blank" rel="noopener noreferrer"');
    }
    append(">");
  }
  function closeAnchor() {
    if (!anchor) return;
    const current = anchor;
    anchor = null;
    open(current.name, current.attrs, true, current.text);
    // Content has already been charged. Move its coalesced chunks without a
    // second charge or a large intermediate join.
    for (const part of current.content.parts) output.add(part);
    append(`</${current.name}>`);
  }
  try {
    const parser = new Parser(
      {
        onattribute() {
          work();
        },
        onopentag(name, attrs) {
          work();
          if (!/^[a-z][a-z0-9:._-]*$/i.test(name)) throw fallback;
          const tag = local(name),
            voidTag = VOID.has(tag);
          const blocked = Boolean(stack.at(-1)?.blocked) || BLOCKED.has(tag);
          if (!voidTag) {
            stack.push({ name, blocked });
            if (stack.length > MAIL_HTML_LIMITS.elementDepth) throw fallback;
          }
          if (blocked || trackingPixel(tag, attrs)) return;
          if (tag === "a") {
            // HTML's parser closes ordinary nested anchors. Ambiguous foreign
            // nested navigation falls back rather than retaining sender markup.
            if (anchor) throw fallback;
            anchor = { name, attrs, content: chunks(), text: "" };
          } else open(name, attrs, tag === "area", attrs.alt ?? attrs["aria-label"] ?? "");
        },
        ontext(text) {
          work();
          if (stack.at(-1)?.blocked) return;
          const style = local(stack.at(-1)?.name ?? "") === "style";
          if (style) {
            // Raw style content must not introduce tags on a browser reparse,
            // including SVG/style parsing differences. Ordinary CSS is retained.
            if (text.includes("<")) throw fallback;
            // CSP already refuses remote stylesheets; @import is also made inert
            // here. A CSS-escaped at-keyword (`@\69mport`) is only hostile.
            if (/@\\/.test(text)) throw fallback;
            text = text.replace(/@import\b/gi, "@senlo-blocked-import");
            if (REMOTE.test(text)) remote = true;
          } else if (anchor)
            anchor.text += text.slice(0, Math.max(0, MAIL_LINK_CODE_UNITS - anchor.text.length));
          value(text, false, style);
        },
        onclosetag(name) {
          work();
          if (VOID.has(local(name))) return;
          const current = stack.pop();
          if (!current || current.name !== name) throw fallback;
          if (current.blocked) return;
          if (local(name) === "a") closeAnchor();
          else append(`</${name}>`);
        },
        oncomment() {
          work();
        },
        onprocessinginstruction() {
          work();
        },
        onerror() {
          throw fallback;
        },
        // Comments, processing instructions and doctypes are not rendered.
      },
      {
        decodeEntities: true,
        lowerCaseTags: true,
        lowerCaseAttributeNames: true,
        recognizeSelfClosing: true,
      },
    );
    parser.end(html);
    closeAnchor();
    return { body: output.parts.join(""), remote };
  } catch (error) {
    if (error === fallback) return null;
    throw error;
  }
}
