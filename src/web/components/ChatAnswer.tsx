import { ANSWER_URL_PATTERN } from "../../core/chat-provider.ts";

/** A source an answer may cite as `[n]`; `label` names it for screen readers. */
export type AnswerSource = { id: string; label?: string } | null;

const CITATION = /\[(\d{1,2}(?:\s*,\s*\d{1,2})*)\]/g;

type Part = string | { url: string } | { cite: number[] };

function split(text: string): Part[] {
  const urls: Part[] = [];
  let last = 0;
  for (const match of text.matchAll(ANSWER_URL_PATTERN)) {
    urls.push(text.slice(last, match.index), { url: match[0] });
    last = match.index + match[0].length;
  }
  urls.push(text.slice(last));
  return urls.flatMap((part) => {
    if (typeof part !== "string") return [part];
    const pieces: Part[] = [];
    let at = 0;
    for (const match of part.matchAll(CITATION)) {
      pieces.push(part.slice(at, match.index), {
        cite: match[1]!.split(",").map((n) => Number(n.trim())),
      });
      at = match.index + match[0].length;
    }
    pieces.push(part.slice(at));
    return pieces;
  });
}

/**
 * An answer as plain text. Only http(s) URLs become links, shown in full and
 * opened on click; a link the server could not find in the mail or question
 * stays plain text. `[n]` opens the cited message. Nothing (images included)
 * is fetched when it renders.
 */
export function ChatAnswer({
  text,
  sources = [],
  unverifiedLinks = [],
}: {
  text: string;
  sources?: AnswerSource[];
  unverifiedLinks?: string[];
}) {
  const unverified = new Set(unverifiedLinks);
  return (
    <p class="whitespace-pre-wrap break-words">
      {split(text).map((part, index) => {
        if (typeof part === "string") return part;
        if ("url" in part)
          return unverified.has(part.url) ? (
            <span key={index} class="chat-unverified-link" title="Not found in your mail">
              {part.url}
              <span class="sr-only"> (link not found in your mail)</span>
            </span>
          ) : (
            <a
              key={index}
              href={part.url}
              target="_blank"
              rel="noopener noreferrer nofollow"
              referrerpolicy="no-referrer"
              class="underline underline-offset-2"
            >
              {part.url}
            </a>
          );
        return part.cite.map((n) => {
          const source = sources[n - 1];
          return source ? (
            <a
              key={`${index}-${n}`}
              href={`/app?mail=${encodeURIComponent(source.id)}`}
              class="chat-citation"
              aria-label={`Source ${n}${source.label ? `: ${source.label}` : ""}`}
            >
              {n}
            </a>
          ) : (
            `[${n}]`
          );
        });
      })}
    </p>
  );
}
