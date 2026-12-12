import PostalMime from "postal-mime";
import type { AppBindings } from "./env.ts";
import { fileBucket } from "./attachments.ts";
import { contentDigest, originalBytes, ownedOriginal } from "./mail-transfer.ts";
import { renderMailHtml } from "./mail-html-render.ts";
import { MAIL_MIME_OPTIONS } from "./mail-mime.ts";
import { workspaceObject } from "./object-encryption.ts";
import { retireKeys } from "./object-purge.ts";

/** Bounds for the reader document; larger HTML falls back to the text view. */
export { MAIL_HTML_LIMITS } from "./mail-html-render.ts";

// The security boundary is this policy plus the reader frame's sandbox: no
// script, plugin, form, frame or network load can run, so remote images and
// trackers stay blocked. Same-origin framing lets the reader size the frame;
// links leave only as new top-level tabs without an opener.
export const MAIL_HTML_SANDBOX = "allow-same-origin allow-popups allow-popups-to-escape-sandbox";
function mailHtmlHeaders(images: string) {
  return Object.freeze({
    "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; img-src ${images}; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox ${MAIL_HTML_SANDBOX}`,
    "X-Frame-Options": "SAMEORIGIN",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Referrer-Policy": "no-referrer",
    // Sender links must not be resolved before a click, in either image mode.
    "X-DNS-Prefetch-Control": "off",
  });
}
export const MAIL_HTML_HEADERS = mailHtmlHeaders("data:");
/**
 * When images show (a safe message, or the reader chose "Show images"): HTTPS
 * images load straight from the sender (no referrer), everything else stays
 * blocked.
 */
export const MAIL_HTML_HEADERS_WITH_IMAGES = mailHtmlHeaders("data: https:");

/**
 * Images show by default only on received mail whose From domain Cloudflare
 * authenticated (aligned DMARC pass) and that is not spam (ADR 0246). Anything
 * else (imported, unauthenticated or spam mail) waits for "Show images".
 */
export function imagesShownByDefault(message: {
  source: string;
  senderDmarc: string;
  folder: string;
  spamVerdict: string;
}) {
  return (
    message.source === "inbound" &&
    message.senderDmarc === "pass" &&
    message.folder !== "spam" &&
    message.spamVerdict !== "spam"
  );
}

type Remote = "none" | "blocked" | "shown";

function prelude(body: "html" | "text", remote: Remote) {
  return [
    "<!doctype html>",
    '<meta charset="utf-8">',
    `<meta name="senlo-body" content="${body}">`,
    `<meta name="senlo-remote" content="${remote}">`,
    '<meta name="referrer" content="no-referrer">',
    // Mail is authored for a light page; keep it legible inside the dark app. The reader
    // sizes the frame to its document, so the document never scrolls on its own: a wheel
    // over the mail scrolls the conversation.
    "<style data-senlo>:root{color-scheme:light}html{background:#fff;color:#1f2328;overflow-y:hidden}",
    "body{margin:0;padding:16px 20px;font:15px/1.5 system-ui,sans-serif;overflow-wrap:anywhere}",
    "img{max-width:100%;height:auto}</style>",
  ].join("");
}

/** Bump to discard every cached render (the deploy version also does). */
const RENDER_FORMAT = "1";
const RENDER_META = {
  stamp: "senlo-render",
  body: "senlo-render-body",
  remote: "senlo-render-remote",
};
type Rendered = { body: "text" } | { body: "html"; remote: boolean; html: string };

/**
 * Renders an owned message's HTML part, or a text marker when it has none.
 *
 * Rendering decrypts and parses the whole original, attachments included
 * (~1 s and ~200 MiB for a 25 MiB message), so the sanitised result is kept as
 * a stored file at `mail-html/<mail id>` and later opens read only that. The
 * cached copy counts only while its stamp matches: this format, the deployed
 * Worker version (so a renderer change never serves an old render), the exact
 * original and the document URL. It is encrypted like every stored file
 * (ADR 0151), and each write retires its key for the delayed purge
 * (ADR 0157): it is deleted 31 days after its last render, and no later than
 * that after the message is deleted, like the original itself.
 */
export async function mailHtmlDocument(
  env: AppBindings,
  orgId: string,
  mailId: string,
  origin: string,
  images: "show" | "block" = "block",
) {
  const original = await ownedOriginal(env, orgId, mailId);
  const documentUrl = new URL(`/api/mail/${encodeURIComponent(mailId)}/html`, origin).href;
  const stamp = await contentDigest(
    new TextEncoder().encode(
      JSON.stringify([
        RENDER_FORMAT,
        env.CF_VERSION_METADATA?.id ?? "local",
        original.id,
        original.sha256,
        documentUrl,
      ]),
    ),
  );
  const key = `mail-html/${mailId}`;
  const rendered =
    (await cachedRender(env, key, stamp)) ??
    (await storeRender(env, orgId, key, stamp, await render(env, original, documentUrl)));
  if (rendered.body === "text") return prelude("text", "none");
  const remote = !rendered.remote ? "none" : images === "show" ? "shown" : "blocked";
  return prelude("html", remote) + rendered.html;
}

async function render(
  env: AppBindings,
  original: Awaited<ReturnType<typeof ownedOriginal>>,
  documentUrl: string,
): Promise<Rendered> {
  const parsed = await new PostalMime(MAIL_MIME_OPTIONS).parse(await originalBytes(env, original));
  const html = parsed.html?.trim();
  if (!html) return { body: "text" };
  const rendered = renderMailHtml(
    html,
    parsed.attachments,
    documentUrl,
    prelude("html", "blocked").length,
  );
  return rendered
    ? { body: "html", remote: rendered.remote, html: rendered.body }
    : { body: "text" };
}

/** A cached render with this exact stamp; anything else is a miss. */
async function cachedRender(
  env: AppBindings,
  key: string,
  stamp: string,
): Promise<Rendered | null> {
  try {
    const object = await fileBucket(env).get(key);
    const meta = object?.customMetadata;
    if (!object || meta?.[RENDER_META.stamp] !== stamp) return null;
    if (meta[RENDER_META.body] === "text") return { body: "text" };
    if (meta[RENDER_META.body] !== "html") return null;
    return { body: "html", remote: meta[RENDER_META.remote] === "1", html: await object.text() };
  } catch {
    return null;
  }
}

/** Best effort: a failed write still serves this render. The key is retired
 * before the write, so no stored render is ever left without a purge date. */
async function storeRender(
  env: AppBindings,
  orgId: string,
  key: string,
  stamp: string,
  rendered: Rendered,
) {
  try {
    await retireKeys(env.DB, [key], Date.now()).run();
    await fileBucket(env).put(key, rendered.body === "html" ? rendered.html : "", {
      httpMetadata: { contentType: "application/octet-stream" },
      customMetadata: {
        ...workspaceObject(orgId),
        [RENDER_META.stamp]: stamp,
        [RENDER_META.body]: rendered.body,
        [RENDER_META.remote]: rendered.body === "html" && rendered.remote ? "1" : "0",
      },
    });
  } catch {
    // The next open renders again.
  }
  return rendered;
}
