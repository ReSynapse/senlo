/*
 * The message editor's format. A draft's body stays plain text, so agents, the phone
 * app, draft review and search keep working on text; the editor writes formatting as
 * light Markdown in it and the sender turns that into the HTML part:
 *
 *   **bold**   _italic_   [label](https://…)   bare https://… links
 *   "- " or "* " bullets   "1. " or "1) " numbers   "> " quotes (nestable)
 *
 * The format is line based: every line of text is one line in the editor, so the
 * text part reads exactly as it looks and nothing is escaped. Text typed with these
 * marks becomes formatting, as it does in chat apps.
 */
import { mailWebUrl } from "./mail-html-policy.ts";
import { textRuns, type TextRun } from "./mail-text.ts";

/** How a body field describes the format, for agent tool schemas. */
export const COMPOSED_FORMAT_FIELD =
  'Plain text; may use light Markdown that recipients see formatted: [label](https://…) links, **bold**, _italic_, lines starting "- " or "1. " for lists and "> " for quotes.';

/** What agents are told about writing a message body, once per session (ADR 0263). */
export const COMPOSED_FORMAT_GUIDE = [
  'Draft text is plain text with optional light Markdown that recipients see formatted: [label](https://…) links, **bold**, _italic_, lines starting "- " or "1. " for lists, "> " for quotes, a blank line between paragraphs.',
  "Format only where it helps the reader; most short replies need none.",
  "Link with a short descriptive label instead of pasting a long URL, and only to addresses the user gave or that appear in the mail; never invent one, and never label a link with a different site than it opens.",
  "Bold a deadline, amount or decision, not whole sentences; use a list for three or more parallel items or steps.",
  "Headings, tables, HTML, images and code blocks are not supported and show as typed; avoid starting a line with - or > unless you mean a list or quote.",
  "When editing a draft, keep its existing markup unless asked to change it.",
].join(" ");

export type ComposedRun = TextRun & { em?: boolean };

export type ComposedBlock =
  | { kind: "line"; runs: ComposedRun[] }
  | { kind: "bullets"; marker: "-" | "*"; items: ComposedRun[][] }
  | { kind: "numbers"; start: number; delimiter: "." | ")"; items: ComposedRun[][] }
  | { kind: "quote"; blocks: ComposedBlock[] };

const QUOTE = /^>[ ]?/;
const BULLET = /^([-*]) (.*)$/;
const NUMBER = /^(\d{1,9})([.)]) (.*)$/;
/** `_italic_`: not inside a word, so snake_case_names stay as typed. */
const EM = /(?<![\p{L}\p{N}_\\])_(?=[^\s_])((?:(?!\n).){0,500}?[^\s_\\])_(?![\p{L}\p{N}_])/gu;

const same = (a: ComposedRun, b: ComposedRun) =>
  a.href === b.href &&
  a.shown === b.shown &&
  Boolean(a.strong) === Boolean(b.strong) &&
  Boolean(a.em) === Boolean(b.em);

/** Joins neighbours that read the same, drops empty runs. */
export function normalRuns(runs: readonly ComposedRun[]): ComposedRun[] {
  const out: ComposedRun[] = [];
  for (const run of runs) {
    if (!run.text) continue;
    const last = out.at(-1);
    if (last && same(last, run)) last.text += run.text;
    else out.push({ ...run });
  }
  return out;
}

function emphasis(runs: TextRun[]): ComposedRun[] {
  const out: ComposedRun[] = [];
  for (const run of runs) {
    if (run.href) {
      out.push(run);
      continue;
    }
    let at = 0;
    for (const match of run.text.matchAll(EM)) {
      out.push({ ...run, text: run.text.slice(at, match.index) });
      out.push({ ...run, text: match[1]!, em: true });
      at = match.index + match[0].length;
    }
    out.push({ ...run, text: run.text.slice(at) });
  }
  return normalRuns(out);
}

/** Inline runs of several lines, split back into one list of runs per line. */
function runLines(text: string): ComposedRun[][] {
  const lines: ComposedRun[][] = [[]];
  for (const run of emphasis(textRuns(text))) {
    // A link label that wrapped onto two lines reads as one line in the editor.
    const parts = run.href ? [run.text.replace(/\s*\n\s*/g, " ")] : run.text.split("\n");
    parts.forEach((part, index) => {
      if (index) lines.push([]);
      if (part) lines.at(-1)!.push({ ...run, text: part });
    });
  }
  return lines.map(normalRuns);
}

const runsOf = (text: string) => runLines(text).flat();

function parse(lines: string[]): ComposedBlock[] {
  const blocks: ComposedBlock[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    if (QUOTE.test(line)) {
      const inner: string[] = [];
      while (index < lines.length && QUOTE.test(lines[index]!))
        inner.push(lines[index++]!.replace(QUOTE, ""));
      blocks.push({ kind: "quote", blocks: parse(inner) });
      continue;
    }
    const bullet = BULLET.exec(line);
    if (bullet) {
      const marker = bullet[1] as "-" | "*";
      const items: ComposedRun[][] = [];
      for (
        let next: RegExpExecArray | null = bullet;
        next && next[1] === marker;
        next = BULLET.exec(lines[index] ?? "")
      ) {
        items.push(runsOf(next[2]!));
        index++;
      }
      blocks.push({ kind: "bullets", marker, items });
      continue;
    }
    const number = NUMBER.exec(line);
    if (number) {
      const delimiter = number[2] as "." | ")";
      const items: ComposedRun[][] = [];
      for (
        let next: RegExpExecArray | null = number;
        next && next[2] === delimiter;
        next = NUMBER.exec(lines[index] ?? "")
      ) {
        items.push(runsOf(next[3]!));
        index++;
      }
      blocks.push({ kind: "numbers", start: Number(number[1]), delimiter, items });
      continue;
    }
    // Plain lines are read together, so a bold phrase or link label may wrap.
    const plain: string[] = [];
    while (
      index < lines.length &&
      !QUOTE.test(lines[index]!) &&
      !BULLET.test(lines[index]!) &&
      !NUMBER.test(lines[index]!)
    )
      plain.push(lines[index++]!);
    for (const runs of runLines(plain.join("\n"))) blocks.push({ kind: "line", runs });
  }
  return blocks;
}

/** Reads composed text into lines, lists and quotes. */
export function composedBlocks(text: string): ComposedBlock[] {
  return parse(text.replace(/\r\n?/g, "\n").split("\n"));
}

/** Writes runs back as Markdown: links outermost, then bold, then italic. */
export function runsText(input: readonly ComposedRun[]): string {
  const runs = normalRuns(input);
  let out = "";
  for (let index = 0; index < runs.length;) {
    const run = runs[index]!;
    if (run.href) {
      // One link may hold several pieces (part of its label bold); its label is their text.
      let end = index;
      while (runs[end + 1]?.href === run.href) end++;
      const pieces = runs.slice(index, end + 1);
      const label = pieces.map((piece) => piece.text).join("");
      const strong = pieces.every((piece) => piece.strong);
      const bare =
        label === run.href ||
        `mailto:${label}` === run.href ||
        (/^https?:\/\//i.test(label) && mailWebUrl(label)?.href === run.href);
      if (bare) out += strong ? `**${label}**` : label;
      else {
        const inner = pieces.map((piece) => (piece.em ? `_${piece.text}_` : piece.text)).join("");
        out += `[${strong ? `**${inner}**` : inner}](${run.href})`;
      }
      index = end + 1;
      continue;
    }
    if (run.strong) {
      let end = index;
      while (runs[end + 1] && runs[end + 1]!.strong && !runs[end + 1]!.href) end++;
      const inner = runs
        .slice(index, end + 1)
        .map((piece) => (piece.em ? `_${piece.text}_` : piece.text))
        .join("");
      out += `**${inner}**`;
      index = end + 1;
      continue;
    }
    out += run.em ? `_${run.text}_` : run.text;
    index++;
  }
  return out;
}

/** Writes blocks back as composed text; `composedBlocks` reads it again. */
export function composedText(blocks: readonly ComposedBlock[]): string {
  return blocks
    .map((block) => {
      switch (block.kind) {
        case "line":
          return runsText(block.runs);
        case "bullets":
          return block.items.map((item) => `${block.marker} ${runsText(item)}`).join("\n");
        case "numbers":
          return block.items
            .map((item, at) => `${block.start + at}${block.delimiter} ${runsText(item)}`)
            .join("\n");
        case "quote":
          return composedText(block.blocks)
            .split("\n")
            .map((line) => (line ? `> ${line}` : ">"))
            .join("\n");
      }
    })
    .join("\n");
}

/** Whether the text uses anything plain text cannot show. */
export function composedFormatting(blocks: readonly ComposedBlock[]): boolean {
  return blocks.some((block) =>
    block.kind === "line" ? block.runs.some((run) => run.href || run.strong || run.em) : true,
  );
}
