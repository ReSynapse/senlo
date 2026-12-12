import { createApiClient } from "../../src/core/api/client.ts";
import * as c from "../../src/core/contracts/mail-export.ts";

const text = new TextEncoder();
export const portableDigest = async (bytes: Uint8Array) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
export async function portableExportFixture(count = 2) {
  const mailbox = { id: "box", name: "Dogfood", address: "alex@business.test" };
  const records: { metadata: c.ExportMessage; eml: Uint8Array; attachment: Uint8Array }[] = [];
  for (let index = 0; index < count; index++) {
    const id = `message-${String(index).padStart(4, "0")}`;
    const attachment = Uint8Array.of(0, 255, index % 256, 13, 10, 128);
    const eml = text.encode(
      [
        "From: alice@example.test",
        `To: ${mailbox.address}`,
        `Subject: Message ${index}`,
        `Message-ID: <${id}@example.test>`,
        "Date: Mon, 1 Jan 2024 09:30:00 +0000",
        "MIME-Version: 1.0",
        'Content-Type: multipart/mixed; boundary="fixture"',
        "",
        "--fixture",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "Preserved body 🌿",
        "--fixture",
        "Content-Type: application/octet-stream",
        'Content-Disposition: attachment; filename="proof.bin"',
        "Content-Transfer-Encoding: base64",
        "",
        btoa(String.fromCharCode(...attachment)),
        "--fixture--",
        "",
      ].join("\r\n"),
    );
    const fingerprint = await portableDigest(text.encode(`fingerprint-${id}`));
    const source = JSON.stringify({
      Version: 1,
      Payload: { WriterType: 0, ID: `proton-${id}`, UnsupportedField: { preserve: true } },
    });
    const metadata = c.exportMessageSchema.parse({
      fingerprint,
      message: {
        id,
        mailboxId: mailbox.id,
        from: "alice@example.test",
        to: mailbox.address,
        senderName: "Alice",
        subject: `Message ${index}`,
        text: "Preserved body 🌿",
        folder: "archive",
        originFolder: "inbox",
        unread: true,
        starred: true,
        categoryId: "category",
        confidence: 94,
        classificationModel: "clef",
        receivedAt: "2024-01-01T09:30:00.000Z",
        replyToId: null,
        isDemo: false,
        deliveryState: "idle",
        messageId: `<${id}@example.test>`,
        source: "import",
        hasOriginal: true,
        contentTruncated: false,
        attachmentRevision: 1,
      },
      category: { id: "category", name: "Clients", description: "Client messages", color: "sage" },
      preservedOriginal: {
        source: "proton",
        sourceKey: await portableDigest(text.encode(id)),
        metadata: source,
        labels: ["Clients/Active"],
        sha256: await portableDigest(eml),
        size: eml.length,
      },
      eml: { kind: "original", sha256: await portableDigest(eml), size: eml.length },
      attachments: [
        {
          id: `attachment-${id}`,
          filename: "proof.bin",
          type: "application/octet-stream",
          disposition: "attachment",
          contentId: null,
          size: attachment.length,
          sha256: await portableDigest(attachment),
        },
      ],
    });
    records.push({ metadata, eml, attachment });
  }
  const calls: string[] = [];
  let pass = 0;
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input), "https://fixture.test");
    calls.push(url.pathname + url.search);
    if (url.pathname === "/api/mailboxes")
      return Response.json({
        mailboxes: [mailbox],
        classificationAvailable: false,
        deliveryMode: "local",
      });
    if (url.pathname === `/api/mailboxes/${mailbox.id}/export`) {
      if (!url.searchParams.has("cursor")) pass++;
      const after = url.searchParams.get("cursor"),
        start = after ? records.findIndex((row) => row.metadata.message.id === after) + 1 : 0;
      const page = records.slice(start, start + c.EXPORT_PAGE_SIZE);
      return Response.json({
        format: c.MAILBOX_EXPORT_FORMAT,
        mailbox,
        totalCount: records.length,
        entries: page.map((row) => ({
          id: row.metadata.message.id,
          fingerprint: row.metadata.fingerprint,
        })),
        nextCursor: start + page.length < records.length ? page.at(-1)!.metadata.message.id : null,
      });
    }
    const record = records.find((row) => url.pathname.split("/")[3] === row.metadata.message.id);
    if (!record) return new Response(null, { status: 404 });
    if (url.searchParams.get("fingerprint") !== record.metadata.fingerprint)
      return new Response(null, { status: 409 });
    if (url.pathname.endsWith("/export")) return Response.json(record.metadata);
    if (url.pathname.endsWith("/export-content")) return new Response(new Uint8Array(record.eml));
    if (url.pathname.includes("/export-attachments/"))
      return new Response(new Uint8Array(record.attachment));
    return new Response(null, { status: 404 });
  };
  return {
    api: createApiClient({ baseUrl: "", fetch: fetcher }),
    fetcher,
    records,
    calls,
    mailbox,
    inventoryPasses: () => pass,
  };
}
