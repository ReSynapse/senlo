import assert from "node:assert/strict";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { assertStepUp } from "../support/mcp-access.ts";
import { createDb } from "../../src/worker/db/client.ts";
import { createAuth } from "../../src/worker/auth.ts";
import {
  agentDraftOperation,
  mail,
  mailAttachment,
  member,
  oauthClient,
  oauthConsent,
} from "../../src/worker/db/schema/index.ts";
import { receiveEmail } from "../../src/worker/inbound.ts";
import { agentForwardReceipt } from "../../src/core/contracts/agents.ts";

type Rpc = {
  result?: { isError?: boolean; structuredContent?: unknown; content?: { text: string }[] };
  error?: unknown;
};
async function rpc(response: Response): Promise<Rpc> {
  assert.equal(response.status, 200);
  const raw = await response.text();
  return JSON.parse(raw.match(/^data: (.+)$/m)?.[1] || raw) as Rpc;
}
async function failure(response: Response) {
  const body = await rpc(response);
  assert.ok(body.result?.isError, JSON.stringify(body));
  return JSON.parse(body.result!.content![0]!.text).error as { code: string; message: string };
}

function inbound(address: string) {
  return [
    "From: Billing <billing@example.test>",
    `To: ${address}`,
    "Message-ID: <invoice-7@example.test>",
    "Subject: Invoice 7",
    "Date: Tue, 24 Nov 2026 09:00:00 +0000",
    "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="files"',
    "",
    "--files",
    "Content-Type: text/plain",
    "",
    "Your invoice is attached.",
    "--files",
    "Content-Type: application/pdf",
    'Content-Disposition: attachment; filename="invoice-7.pdf"',
    "Content-Transfer-Encoding: base64",
    "",
    "JVBERi0xLjQK",
    "--files",
    "Content-Type: text/csv",
    'Content-Disposition: attachment; filename="lines.csv"',
    "Content-Transfer-Encoding: base64",
    "",
    "YSxiCjEsMgo=",
    "--files--",
    "",
  ].join("\r\n");
}

test("forward_message stages a reviewed forward draft with the original's files and never sends", async () => {
  const t = await createTestApp(),
    originalFetch = globalThis.fetch;
  try {
    const a = await t.signUp("agent-forward@example.test", "Forwarder");
    const b = await t.signUp("agent-forward-foreign@example.test", "Other");
    const db = createDb(t.env.DB);
    const boxesOf = async (cookie: string) =>
      (
        (await (await t.request("/api/mailboxes", { cookie })).json()) as {
          mailboxes: { id: string; address: string }[];
        }
      ).mailboxes;
    const [box] = await boxesOf(a.cookie);
    const [foreignBox] = await boxesOf(b.cookie);
    const data = new TextEncoder().encode(inbound(box!.address));
    let rejected: string | null = null;
    await receiveEmail(
      {
        from: "billing@example.test",
        to: box!.address,
        raw: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(data);
            controller.close();
          },
        }),
        rawSize: data.byteLength,
        headers: new Headers(),
        setReject(reason: string) {
          rejected = reason;
        },
        forward: async () => ({ messageId: "forward-test" }),
        reply: async () => ({ messageId: "reply-test" }),
      } satisfies ForwardableEmailMessage,
      t.env,
      { waitUntil() {} },
    );
    assert.equal(rejected, null);
    const [source] = await db
      .select()
      .from(mail)
      .where(eq(mail.messageId, "<invoice-7@example.test>"));
    assert.ok(source);
    const orgId = source.organizationId;
    const sourceFiles = await db
      .select()
      .from(mailAttachment)
      .where(eq(mailAttachment.mailId, source.id));
    assert.equal(sourceFiles.length, 2);

    const [ownMember] = await db.select().from(member).where(eq(member.organizationId, orgId));
    const clientId = "forward-client",
      grantId = crypto.randomUUID(),
      now = new Date();
    const auth = createAuth(db, {
      appName: "senlo",
      baseURL: "https://app.test",
      secret: t.env.BETTER_AUTH_SECRET,
    });
    await auth.$context;
    const currentSession = await auth.api.getSession({
      headers: new Headers({ cookie: a.cookie }),
      query: { disableCookieCache: true },
    });
    assert.ok(currentSession);
    await db.insert(oauthClient).values({
      id: crypto.randomUUID(),
      clientId,
      name: "Bookkeeping",
      disabled: false,
      redirectUris: ["https://client.example.test/callback"],
    });
    await db.insert(oauthConsent).values({
      id: grantId,
      clientId,
      userId: ownMember!.userId,
      scopes: ["mail:read"],
      createdAt: now,
      updatedAt: now,
    });
    const token = async (scope: string) =>
      (
        await auth.api.signJWT({
          body: {
            payload: {
              sub: ownMember!.userId,
              scope,
              client_id: clientId,
              "https://senlo.me/consent": grantId,
              "https://senlo.me/session": currentSession.session.id,
              iat: Math.floor(Date.now() / 1000),
            },
            overrideOptions: {
              jwt: {
                issuer: "https://app.test/api/auth",
                audience: "https://app.test/api/mcp",
                expirationTime: "10m",
              },
            },
          },
        })
      ).token;
    globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://app.test/api/auth/jwks")
        throw new Error("The MCP route fetched its own key set over HTTP.");
      return originalFetch(input, init);
    };
    const call = (bearer: string, args: Record<string, unknown>) =>
      t.request("/api/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${bearer}`,
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-11-25",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "forward_message", arguments: { organizationId: orgId, ...args } },
        }),
      });
    const requestId = crypto.randomUUID();
    const args = {
      requestId,
      id: source.id,
      to: "books@example.test",
      text: "For the books.",
    };

    // mail:read alone cannot stage drafts.
    await assertStepUp(await call(await token("mail:read"), args), "mail:draft");

    await db
      .update(oauthConsent)
      .set({ scopes: ["mail:read", "mail:draft"] })
      .where(eq(oauthConsent.id, grantId));
    const drafter = await token("mail:draft");
    const first = await rpc(await call(drafter, args));
    assert.ok(!first.result?.isError, JSON.stringify(first));
    const receipt = agentForwardReceipt.parse(first.result!.structuredContent);
    assert.deepEqual(receipt.attachments, { copied: 2, total: 2 });
    assert.equal(receipt.notice, null);
    assert.equal(receipt.operation.kind, "create");
    assert.match(receipt.operation.url, /workspace=.*&mail=/);
    // The receipt carries no message content.
    assert.ok(!JSON.stringify(first).includes("Your invoice is attached."));

    const [draft] = await db.select().from(mail).where(eq(mail.id, receipt.operation.id));
    // The receipt's revision includes the attached files, so a follow-up edit applies.
    assert.equal(receipt.operation.appliedRevision, draft!.sendRevision);
    assert.equal(draft!.folder, "drafts");
    assert.equal(draft!.deliveryState, "idle");
    assert.equal(draft!.to, "books@example.test");
    assert.equal(draft!.subject, "Fwd: Invoice 7");
    assert.equal(draft!.from, box!.address);
    assert.match(
      draft!.text,
      /^For the books\.\n\n---------- Forwarded message ---------\nFrom: Billing <billing@example\.test>\n[\s\S]*Subject: Invoice 7\n\nYour invoice is attached\.$/,
    );
    const copies = await db
      .select()
      .from(mailAttachment)
      .where(and(eq(mailAttachment.mailId, draft!.id), eq(mailAttachment.state, "ready")));
    assert.deepEqual(
      copies.map((row) => [row.filename, row.size, row.sha256]).sort(),
      sourceFiles.map((row) => [row.filename, row.size, row.sha256]).sort(),
    );
    // Nothing was sent.
    assert.equal(t.outbox.filter((message) => message.template === "user-message").length, 0);
    assert.equal((await db.select().from(mail).where(eq(mail.folder, "sent"))).length, 0);

    // A retry with the same requestId returns the same draft and copies nothing twice.
    const again = agentForwardReceipt.parse(
      (await rpc(await call(drafter, args))).result!.structuredContent,
    );
    assert.equal(again.operation.id, receipt.operation.id);
    assert.deepEqual(again.attachments, { copied: 2, total: 2 });
    assert.equal(
      (await db.select().from(mailAttachment).where(eq(mailAttachment.mailId, draft!.id))).length,
      2,
    );
    assert.equal(
      (
        await db
          .select()
          .from(agentDraftOperation)
          .where(eq(agentDraftOperation.requestId, requestId))
      ).length,
      1,
    );
    // Different choices under the same requestId conflict.
    assert.equal(
      (await failure(await call(drafter, { ...args, text: "Something else." }))).code,
      "conflict",
    );

    // A draft cannot be forwarded; foreign and unknown messages stay not found.
    assert.equal(
      (
        await failure(
          await call(drafter, { ...args, requestId: crypto.randomUUID(), id: draft!.id }),
        )
      ).code,
      "invalid_request",
    );
    const foreignDraft = (await (
      await t.request("/api/mail/drafts", {
        cookie: b.cookie,
        method: "POST",
        body: JSON.stringify({
          requestId: crypto.randomUUID(),
          mailboxId: foreignBox!.id,
          to: "x@example.test",
          subject: "Private",
          text: "Private.",
        }),
      })
    ).json()) as { message: { id: string } };
    for (const id of [foreignDraft.message.id, "missing"])
      assert.equal(
        (await failure(await call(drafter, { ...args, requestId: crypto.randomUUID(), id }))).code,
        "not_found",
      );
    // A mailbox from another workspace is refused.
    const refused = await failure(
      await call(drafter, {
        ...args,
        requestId: crypto.randomUUID(),
        mailboxId: foreignBox!.id,
      }),
    );
    assert.notEqual(refused.code, "unknown_outcome");
  } finally {
    globalThis.fetch = originalFetch;
    await t.dispose();
  }
});
