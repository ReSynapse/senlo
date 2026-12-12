/*
 * The HTML alternative of a human message. The text part is always sent exactly as
 * typed; an HTML part joins it only when the text carries formatting a mail client
 * cannot show from plain text (the editor's format in `src/core/mail-compose.ts`:
 * links, bold, italic, lists, quotes) or a signature logo. Everything else is
 * escaped text with its line breaks kept.
 */
import {
  SIGNATURE_SEPARATOR,
  signatureLogoUrl,
  signatureTail,
} from "../core/contracts/mailbox-settings.ts";
import {
  composedBlocks,
  composedFormatting,
  type ComposedBlock,
  type ComposedRun,
} from "../core/mail-compose.ts";

export const escapeHtml = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

function runHtml(run: ComposedRun) {
  let html = escapeHtml(run.text);
  if (run.em) html = `<em>${html}</em>`;
  if (run.strong) html = `<strong>${html}</strong>`;
  if (run.href) {
    const href = escapeHtml(run.href);
    // A label naming another site never hides where the link goes: show the address too.
    html = run.shown
      ? `${html} (<a href="${href}">${escapeHtml(run.href)}</a>)`
      : `<a href="${href}">${html}</a>`;
  }
  return html;
}

const runsHtml = (runs: readonly ComposedRun[]) => runs.map(runHtml).join("");

const LIST = 'style="margin:0 0 0 1.5em;padding:0"';
const QUOTE = 'style="margin:0 0 0 0.8ex;border-left:1px solid #ccc;padding-left:1ex"';

/** Consecutive lines share one block with `<br>` between them; `bare` leaves lines that
 * stand alone unwrapped (a signature cell). */
function blocksHtml(blocks: readonly ComposedBlock[], bare = false): string {
  let out = "",
    lines: string[] = [];
  const flush = () => {
    if (lines.length)
      out +=
        bare && blocks.every((block) => block.kind === "line")
          ? lines.join("<br>")
          : `<div>${lines.join("<br>")}</div>`;
    lines = [];
  };
  for (const block of blocks) {
    if (block.kind === "line") {
      lines.push(runsHtml(block.runs));
      continue;
    }
    flush();
    if (block.kind === "bullets")
      out += `<ul ${LIST}>${block.items.map((item) => `<li>${runsHtml(item)}</li>`).join("")}</ul>`;
    else if (block.kind === "numbers")
      out += `<ol ${LIST}${block.start === 1 ? "" : ` start="${block.start}"`}>${block.items
        .map((item) => `<li>${runsHtml(item)}</li>`)
        .join("")}</ol>`;
    else out += `<blockquote ${QUOTE}>${blocksHtml(block.blocks)}</blockquote>`;
  }
  flush();
  return out;
}

/** The text as HTML: links, bold, italic, lists and quotes; everything else escaped. */
export function textHtml(text: string, bare = false) {
  return blocksHtml(composedBlocks(text), bare);
}

const body = (html: string) => `<div style="white-space:pre-wrap">${html}</div>`;

function signatureTable(logo: string, signature: string) {
  return [
    '<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin-top:16px;font-family:Arial,Helvetica,sans-serif">',
    '<tr><td valign="top" style="padding:0 14px 4px 0">',
    '<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>',
    '<td width="64" height="64" align="center" valign="middle" bgcolor="#101828" style="width:64px;height:64px;background-color:#101828;border-radius:10px">',
    `<img src="${escapeHtml(logo)}" alt="Signature logo" width="56" style="display:block;width:56px;height:auto;border:0">`,
    "</td></tr></table>",
    `</td><td valign="top" style="padding-bottom:4px">${textHtml(signature, true)}</td></tr>`,
    "</table>",
  ].join("");
}

/** The HTML part for a human message, or `undefined` when plain text says it all. */
export function outgoingHtml(text: string, logo: string | null): string | undefined {
  const footer = logo && signatureLogoUrl.safeParse(logo).success ? signatureTail(text) : undefined;
  if (logo && footer) {
    return (
      body(textHtml(text.slice(0, -footer.length))) +
      signatureTable(logo, footer.slice(SIGNATURE_SEPARATOR.length))
    );
  }
  const blocks = composedBlocks(text);
  return composedFormatting(blocks) ? body(blocksHtml(blocks)) : undefined;
}
