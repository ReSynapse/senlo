/*
 * Plain-text mail often carries light Markdown: newsletter tools write their text
 * part with `**bold**`, `[label](https://…)`, `## headings` and `---` dividers, and
 * every sender pastes bare URLs. The reader shows those as bold text, links,
 * headings and dividers instead of raw markup. Nothing else is interpreted: lists,
 * quotes, indentation, single `*` and line breaks stay exactly as sent, since
 * ordinary mail uses them as plain text.
 */
import { MAIL_LINK_CODE_UNITS, mailWebUrl, shownOtherSite } from "./mail-html-policy.ts";

export type TextRun = {
  text: string;
  strong?: boolean;
  /** An http(s) or mailto address the run opens. */
  href?: string;
  /** Set when the link's text names a different site than `href` (check it first). */
  shown?: string;
};

// Mailers wrap long lines, so a label, a bold phrase and the gap before "(" may break once
// per line; a blank line (a new paragraph) ends them.
const LABEL = String.raw`\[((?:[^\[\]\n]|\n(?![ \t]*\n)){1,500})\]\r?\n?\(\s*(<?(?:https?:\/\/|mailto:)[^\s()<>]{1,${MAIL_LINK_CODE_UNITS}}>?)\s*\)`;
const ANGLE = String.raw`<((?:https?:\/\/|mailto:)[^\s<>]{1,${MAIL_LINK_CODE_UNITS}})>`;
const BARE = String.raw`\bhttps?:\/\/[^\s<>"\[\]]{1,${MAIL_LINK_CODE_UNITS}}`;
const STRONG = String.raw`\*\*(?=[^\s*])((?:[^\n]|\n(?![ \t]*\n)){0,500}?[^\s*])\*\*`;
const PATTERN = new RegExp(`${LABEL}|${ANGLE}|(${BARE})|${STRONG}`, "gi");
const LINK_ONLY = new RegExp(`${LABEL}|${ANGLE}|(${BARE})`, "gi");

/** Trailing punctuation belongs to the sentence, not the URL; a closing parenthesis
 * stays when the URL opened one (a Wikipedia link). */
function trimUrl(raw: string) {
  let url = raw.replace(/[.,;:!?'"*_]+$/, "");
  while (url.endsWith(")") && url.split("(").length < url.split(")").length) {
    url = url.slice(0, -1).replace(/[.,;:!?'"*_]+$/, "");
  }
  return url;
}

function target(raw: string, text: string): Pick<TextRun, "href" | "shown"> | null {
  const value = raw.replace(/^<|>$/g, "");
  if (/^mailto:/i.test(value)) {
    try {
      const url = new URL(value);
      return url.href.length <= MAIL_LINK_CODE_UNITS ? { href: url.href } : null;
    } catch {
      return null;
    }
  }
  const url = mailWebUrl(value);
  if (!url) return null;
  const shown = shownOtherSite(url, text);
  return shown ? { href: url.href, shown } : { href: url.href };
}

function push(runs: TextRun[], run: TextRun) {
  const last = runs.at(-1);
  if (last && !last.href && !run.href && Boolean(last.strong) === Boolean(run.strong)) {
    last.text += run.text;
  } else if (run.text) runs.push(run);
}

function scan(text: string, strong: boolean, runs: TextRun[]) {
  const pattern = strong ? LINK_ONLY : PATTERN;
  pattern.lastIndex = 0;
  let at = 0;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const [whole, label, labelUrl, angle, bare, bold] = match;
    let end = match.index + whole.length;
    let run: TextRun[] | null = null;
    if (label !== undefined && labelUrl !== undefined) {
      const inner = /^\*\*([^*][\s\S]*[^*]|[^*])\*\*$/.exec(label.trim());
      const shownText = inner ? inner[1]! : label;
      const link = target(labelUrl, shownText);
      if (link) run = [{ text: shownText, strong: strong || Boolean(inner), ...link }];
    } else if (angle !== undefined) {
      const link = target(angle, "");
      if (link) run = [{ text: angle, strong, ...link }];
    } else if (bare !== undefined) {
      const url = trimUrl(bare);
      end = match.index + url.length;
      const link = target(url, "");
      if (link) run = [{ text: url, strong, ...link }];
    } else if (bold !== undefined) {
      run = [];
      scan(bold, true, run);
    }
    if (!run) {
      // Not a usable link: keep the characters and look again just after this point.
      pattern.lastIndex = match.index + 1;
      continue;
    }
    push(runs, { text: text.slice(at, match.index), strong });
    for (const part of run) push(runs, part);
    at = end;
    pattern.lastIndex = end;
  }
  push(runs, { text: text.slice(at), strong });
}

/** Splits plain mail text into runs of text, bold text and links. Joining every
 * run's `text` gives the text a reader sees: the markup removed, nothing else. */
export function textRuns(text: string): TextRun[] {
  const runs: TextRun[] = [];
  scan(text, false, runs);
  return runs;
}

export type TextBlock =
  | { kind: "text"; runs: TextRun[] }
  | { kind: "heading"; level: 1 | 2 | 3; runs: TextRun[] }
  | { kind: "rule" };

/** A line of only three or more `-`, `*` or `_` (spaces allowed): a divider. */
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
/** `# Heading` to `###### Heading`, optional closing hashes. */
const ATX = /^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/;
/** A line of `=` under a line of text makes that line a heading. */
const UNDERLINE = /^ {0,3}={3,}[ \t]*$/;
/** `#` starts ordinary lines too ("# 1 thing", pasted code), so `#` headings count
 * only in mail that already uses Markdown bold or links. */
const MARKDOWN = /\*\*[^\s*]|\]\r?\n?\(\s*<?(?:https?:|mailto:)/i;

const blank = (line: string) => !line.trim();

/** Splits plain mail text into paragraphs of runs, headings and dividers. Blank lines
 * next to a heading or divider are dropped: the reader spaces those itself. Dividers
 * at either end or repeated add nothing and are dropped too. */
export function textBlocks(text: string): TextBlock[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const markdown = MARKDOWN.test(text);
  const blocks: TextBlock[] = [];
  let pending: string[] = [];
  const flush = () => {
    while (pending.length && blank(pending.at(-1)!)) pending.pop();
    while (pending.length && blank(pending[0]!)) pending.shift();
    if (pending.length) blocks.push({ kind: "text", runs: textRuns(pending.join("\n")) });
    pending = [];
  };
  for (const line of lines) {
    const heading = markdown ? ATX.exec(line) : null;
    const previous = pending.at(-1);
    if (heading) {
      flush();
      const level = Math.min(heading[1]!.length, 3) as 1 | 2 | 3;
      blocks.push({ kind: "heading", level, runs: textRuns(heading[2]!) });
    } else if (UNDERLINE.test(line) && previous !== undefined && !blank(previous)) {
      pending.pop();
      flush();
      blocks.push({
        kind: "heading",
        level: 1,
        runs: textRuns(previous.trim()),
      });
    } else if (RULE.test(line)) {
      flush();
      // A divider separates two things: none at the start, none twice in a row.
      if (blocks.length && blocks.at(-1)!.kind !== "rule") blocks.push({ kind: "rule" });
    } else {
      pending.push(line);
    }
  }
  flush();
  if (blocks.at(-1)?.kind === "rule") blocks.pop();
  return blocks;
}

/** The text without its Markdown markup, for previews: headings on their own
 * paragraph, dividers dropped. */
export function plainTextOf(text: string) {
  return textBlocks(text)
    .flatMap((block) => (block.kind === "rule" ? [] : [block.runs.map((run) => run.text).join("")]))
    .join("\n\n");
}

/** The usenet signature delimiter (RFC 3676 §4.3): a line of `-- `. Mail editors that
 * trim trailing spaces leave `--` and some write the space as a no-break space, so any
 * trailing space counts. Lines may end in LF, CRLF or a lone CR. */
const SIGNATURE_LINE = /(?:^|[\r\n])--[^\S\r\n]*(?:\r\n|\r|\n)/g;

/** Splits plain mail text at its last signature delimiter. Null when there is none or
 * nothing follows it. The delimiter itself belongs to neither part: the reader shows
 * the signature as a block of its own instead. */
export function splitSignature(text: string): { body: string; signature: string } | null {
  let start = -1,
    end = -1;
  for (const match of text.matchAll(SIGNATURE_LINE)) {
    start = match.index;
    end = match.index + match[0].length;
  }
  if (start < 0) return null;
  const signature = text.slice(end).trim();
  if (!signature) return null;
  return { body: text.slice(0, start).trimEnd(), signature };
}
