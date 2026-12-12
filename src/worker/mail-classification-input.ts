const bodyBytes = 4096;
const subjectBytes = 512;

function prefix(text: string, bytes: number) {
  const { read } = new TextEncoder().encodeInto(text, new Uint8Array(bytes));
  return text.slice(0, read);
}

/** Classification gets a bounded excerpt; stored mail and extraction keep their
 * original input. Strip only explicit reply/signature markers. A quote-only
 * message keeps its quoted content, and forwarded messages keep their evidence. */
export function classificationEmail(subject: string, text: string) {
  // The excerpt is 4 KB; 64 K characters leave room for skipped quotes without
  // splitting a 100 K body into lines on every call.
  const source = text
    .slice(0, 64 * 1024)
    .replace(/\r\n?/g, "\n")
    .trim();
  const lines: string[] = [];
  let hasContent = false;
  for (const line of source.split("\n")) {
    if (/^On .{1,500}wrote:\s*$/i.test(line)) {
      if (hasContent) break;
      continue;
    }
    if (hasContent && (/^-- ?$/.test(line) || /^-{2,}\s*Original Message\s*-{2,}\s*$/i.test(line)))
      break;
    if (/^\s*>/.test(line)) continue;
    lines.push(line);
    if (line.trim()) hasContent = true;
  }
  return {
    subject: prefix(subject, subjectBytes),
    text: prefix(lines.join("\n").trim() || source, bodyBytes),
  };
}
