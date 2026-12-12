/** Independent Node-only fixture proofs. This is not an archive reader or app
 * import: the offline operator must not initialize application code. */
import { createHash } from "node:crypto";
const digest = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");
export const SOURCE_FIXTURE_INVENTORY_START = digest("senlo-portable-inventory-v2");
export const sourceFixturePathKey = (path: string) => digest(Buffer.from(path, "utf16le"));
function scalar(value: string | number) {
  if (typeof value === "string") {
    const head = Buffer.alloc(5);
    head[0] = 4;
    head.writeUInt32LE(value.length, 1);
    return Buffer.concat([head, Buffer.from(value, "utf16le")]);
  }
  if (!Number.isFinite(value)) throw new Error("fixture_number");
  const packet = Buffer.alloc(9);
  packet[0] = 3;
  packet.writeDoubleLE(value, 1);
  return packet;
}
export function sourceFixtureMetadata(value: unknown, maximum = 8 * 1024 * 1024): Buffer {
  function packet(value: unknown, depth: number): Buffer {
    if (depth > 16) throw new Error("fixture_depth");
    if (value === null) return Buffer.from([0]);
    if (value === false) return Buffer.from([1]);
    if (value === true) return Buffer.from([2]);
    if (typeof value === "string" || typeof value === "number") return scalar(value);
    const array = Array.isArray(value);
    if (!array && (typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype))
      throw new Error("fixture_type");
    const items = array
      ? value
      : Object.keys(value as object)
          .sort()
          .flatMap((key) => [key, (value as Record<string, unknown>)[key]]);
    const head = Buffer.alloc(5);
    head[0] = array ? 5 : 6;
    head.writeUInt32LE(array ? items.length : items.length / 2, 1);
    const result = Buffer.concat([head, ...items.map((item: unknown) => packet(item, depth + 1))]);
    if (result.length > maximum) throw new Error("fixture_packet_bound");
    return result;
  }
  const result = packet(value, 0);
  if (result.length > maximum) throw new Error("fixture_packet_bound");
  return result;
}
export function sourceFixtureFilePacket(
  value: { path: string; size: number; sha256: string; chunks: number; lastModified: number },
  maximum = 256 * 1024,
) {
  return sourceFixtureMetadata(value, maximum);
}
export class SourceFixtureInventory {
  private value = SOURCE_FIXTURE_INVENTORY_START;
  private closed = false;
  add(id: string, fingerprint: string) {
    if (this.closed) throw new Error("fixture_inventory_closed");
    const bytes = Buffer.from(JSON.stringify({ fingerprint, id })),
      length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    this.value = createHash("sha256")
      .update(Buffer.from(this.value, "hex"))
      .update(length)
      .update(bytes)
      .digest("hex");
  }
  digest() {
    if (this.closed) throw new Error("fixture_inventory_closed");
    this.closed = true;
    return this.value;
  }
  destroy() {
    this.closed = true;
    this.value = "";
  }
}
/** Known state after exactly 4MiB of byte 61. The core test checks both this
 * literal checkpoint and completion against independent Node SHA256. */
export const sourceFixturePrefixCheckpoint = {
  format: "noble-sha256-2.4.0-block-v1" as const,
  bytes: 4194304,
  words: [
    143654329, 3654371614, 1115761905, 754975512, 2434384483, 458081421, 4041901365, 1628432891,
  ],
};
export function sourceFixturePendingHash(prefix: Uint8Array, tail: Uint8Array) {
  const hash = createHash("sha256");
  for (let i = 0; i < 4; i++) hash.update(prefix);
  hash.update(tail);
  return hash.digest("hex");
}
/** A readable pending publication source; no application initialization. */
export function sourceFixtureReadySource(path: string, receivedAt: string, lastModified: number) {
  const raw = new Uint8Array(
      Buffer.from(
        `From: source@example.test\r\nTo: target@example.test\r\nDate: ${new Date(receivedAt).toUTCString()}\r\nSubject: Ready source\r\n\r\nSynthetic ready source.`,
      ),
    ),
    sha256 = digest(raw),
    normalized = {
      from: "source@example.test",
      to: "target@example.test",
      senderName: "",
      subject: "Ready source",
      text: "Synthetic ready source.\n",
      contentTruncated: false,
      messageId: null,
      cc: "",
      bcc: "",
      headerTo: ["target@example.test"],
      replyTo: [],
      rfcMessageId: null,
      inReplyTo: [],
      references: [],
      headersKnown: true,
      attachments: [],
    },
    normalBytes = new Uint8Array(sourceFixtureMetadata(normalized)),
    record = {
      ordinal: 0,
      sourceKey: sourceFixturePathKey(path),
      filename: path,
      issue: null,
      notes: [],
      folder: "inbox",
      originFolder: "inbox",
      receivedAt,
      unread: true,
      starred: false,
      labels: [],
      labelCount: 0,
      labelsIncomplete: false,
      metadata: null,
      generatedMetadata: null,
      source: { path, start: 0, end: raw.length, dialect: null },
      rawSize: raw.length,
      normalized: { size: normalBytes.length, sha256: digest(normalBytes), attachmentCount: 0 },
      mime: { size: raw.length, sha256, chunks: [{ size: raw.length, sha256, cursor: null }] },
    },
    recordBytes = new Uint8Array(sourceFixtureMetadata(record)),
    files = new SourceFixtureInventory(),
    items = new SourceFixtureInventory();
  files.add(
    sourceFixturePathKey(path),
    digest(sourceFixtureFilePacket({ path, size: raw.length, sha256, chunks: 1, lastModified })),
  );
  items.add(record.sourceKey, digest(recordBytes));
  const root = {
    format: "senlo-source-plan-v2",
    source: "eml",
    totalCount: 1,
    readyCount: 1,
    rejectedCount: 0,
    unrecognizedCount: 0,
    sourceFileCount: 1,
    sourceBytes: raw.length,
    sourceFilesSha256: files.digest(),
    inventorySha256: items.digest(),
    mboxDialect: null,
    labels: null,
  };
  return {
    raw,
    normalized,
    normalBytes,
    record,
    recordBytes,
    root,
    rootSha256: digest(sourceFixtureMetadata(root, 16384)),
  };
}
