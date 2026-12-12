/** Deterministic original source magnitudes, generated without a mailbox-sized buffer. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { ARCHIVE_CHUNK_BYTES } from "../../src/core/archive-hash.ts";
import { MAX_IMPORT_MESSAGE_BYTES } from "../../src/core/contracts/mail-transfer.ts";
import type { ArchiveFile } from "../../src/core/mail-archive.ts";
import type { ArchiveFilePort } from "../../src/core/archive-selection.ts";

export const SOURCE_DATE_RESOURCE_FIXTURE = Object.freeze({
  version: "senlo-source-date-resource-v1",
  timezone: "America/Los_Angeles",
  originalModified: 1706745600000,
  date: "Mon, 1 Jan 2024 10:30:00",
  wideMessages: 1003,
  attachmentBytes: ARCHIVE_CHUNK_BYTES + 29,
  oversizeBytes: MAX_IMPORT_MESSAGE_BYTES + 17,
  quotedLines: 4_300_000,
});
export type SourceDateResourceFixture = "wide" | "large-mbox";
export const sourceDateFixtureIdentity = () =>
  createHash("sha256").update(JSON.stringify(SOURCE_DATE_RESOURCE_FIXTURE)).digest("hex");
const encoder = new TextEncoder();
export const sourceDateResourceEml = encoder.encode(
  "From: Alice <alice@example.test>\r\nTo: recipient@example.test\r\n" +
    `Date: ${SOURCE_DATE_RESOURCE_FIXTURE.date}\r\n` +
    "Subject: Source\r\nStatus: R\r\nX-Status: F\r\n\r\nBody 雪 🌿\r\n",
);
const envelope = encoder.encode("From a@example.test Mon Jan  1 10:30:00 2024\n"),
  quoted = encoder.encode(">From x\n");
export interface SourceDateReadMetrics {
  calls: number;
  totalBytes: number;
  maxReadBytes: number;
  fixtureResidentBytes: number;
}
export function createSourceDateResourceFixture(
  kind: SourceDateResourceFixture,
  metrics: SourceDateReadMetrics,
): {
  files: ArchiveFilePort;
  source: "eml" | "mbox";
  expected: {
    files: number;
    messages: number;
    ready: number;
    rejected: number;
    unknown: number;
    canonicalLargeMimeBytes: number | null;
  };
} {
  const wrap = (
    path: string,
    size: number,
    fill: (bytes: Uint8Array, start: number) => void,
  ): ArchiveFile => ({
    path,
    size,
    lastModified: SOURCE_DATE_RESOURCE_FIXTURE.originalModified,
    async read(start, end) {
      assert.ok(
        Number.isSafeInteger(start) &&
          Number.isSafeInteger(end) &&
          start >= 0 &&
          end >= start &&
          end <= size,
      );
      assert.ok(end - start <= ARCHIVE_CHUNK_BYTES);
      metrics.calls++;
      metrics.totalBytes += end - start;
      metrics.maxReadBytes = Math.max(metrics.maxReadBytes, end - start);
      const bytes = new Uint8Array(end - start);
      fill(bytes, start);
      return bytes;
    },
  });
  const fixed = (path: string, bytes: Uint8Array) =>
    wrap(path, bytes.length, (part, start) => part.set(bytes.subarray(start, start + part.length)));
  metrics.fixtureResidentBytes = sourceDateResourceEml.length + envelope.length + quoted.length;
  if (kind === "large-mbox") {
    const prefix = new Uint8Array(envelope.length + sourceDateResourceEml.length);
    prefix.set(envelope);
    prefix.set(sourceDateResourceEml, envelope.length);
    metrics.fixtureResidentBytes += prefix.length;
    const size = prefix.length + quoted.length * SOURCE_DATE_RESOURCE_FIXTURE.quotedLines;
    const original = wrap("Archive.mbox", size, (bytes, start) => {
      for (let at = 0; at < bytes.length; at++) {
        const position = start + at;
        bytes[at] =
          position < prefix.length
            ? prefix[position]!
            : quoted[(position - prefix.length) % quoted.length]!;
      }
    });
    assert.ok(size > MAX_IMPORT_MESSAGE_BYTES);
    return {
      files: { length: 1, get: () => original },
      source: "mbox",
      expected: {
        files: 1,
        messages: 1,
        ready: 1,
        rejected: 0,
        unknown: 0,
        canonicalLargeMimeBytes:
          sourceDateResourceEml.length + 7 * SOURCE_DATE_RESOURCE_FIXTURE.quotedLines,
      },
    };
  }
  const attachment = Buffer.alloc(SOURCE_DATE_RESOURCE_FIXTURE.attachmentBytes);
  for (let at = 0; at < attachment.length; at++) attachment[at] = at % 251;
  const multipart = encoder.encode(
    new TextDecoder().decode(sourceDateResourceEml).split("\r\n\r\n")[0] +
      '\r\nContent-Type: multipart/mixed; boundary="files"\r\n\r\n--files\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nBody 雪\r\n--files\r\nContent-Type: application/octet-stream\r\nContent-Disposition: inline; filename="file.bin"\r\nContent-Transfer-Encoding: base64\r\n\r\n' +
      attachment.toString("base64") +
      "\r\n--files--\r\n",
  );
  attachment.fill(0);
  const unknown = encoder.encode("unknown");
  metrics.fixtureResidentBytes += multipart.length + unknown.length;
  return {
    files: {
      length: SOURCE_DATE_RESOURCE_FIXTURE.wideMessages + 3,
      get(index) {
        assert.ok(Number.isSafeInteger(index) && index >= 0 && index < this.length);
        if (index < SOURCE_DATE_RESOURCE_FIXTURE.wideMessages)
          return fixed(`folder/Inbox/${index}.eml`, sourceDateResourceEml);
        if (index === SOURCE_DATE_RESOURCE_FIXTURE.wideMessages)
          return fixed("folder/Inbox/attachment.eml", multipart);
        if (index === SOURCE_DATE_RESOURCE_FIXTURE.wideMessages + 1)
          return wrap(
            "folder/Archive/oversized.eml",
            SOURCE_DATE_RESOURCE_FIXTURE.oversizeBytes,
            (part, start) => {
              if (start < sourceDateResourceEml.length)
                part.set(
                  sourceDateResourceEml.subarray(
                    start,
                    Math.min(start + part.length, sourceDateResourceEml.length),
                  ),
                );
            },
          );
        return fixed("folder/README.txt", unknown);
      },
    },
    source: "eml",
    expected: {
      files: SOURCE_DATE_RESOURCE_FIXTURE.wideMessages + 3,
      messages: SOURCE_DATE_RESOURCE_FIXTURE.wideMessages + 2,
      ready: SOURCE_DATE_RESOURCE_FIXTURE.wideMessages + 1,
      rejected: 1,
      unknown: 1,
      canonicalLargeMimeBytes: null,
    },
  };
}
