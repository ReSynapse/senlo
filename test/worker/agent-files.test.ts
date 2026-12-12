import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { createDb } from "../../src/worker/db/client.ts";
import { createAuth } from "../../src/worker/auth.ts";
import {
  mailbox,
  member,
  oauthClient,
  oauthConsent,
  session,
} from "../../src/worker/db/schema/index.ts";
import { agentFileLinkPath, type AgentFileLink } from "../../src/worker/agent-file-links.ts";
import {
  agentFileList,
  agentFileReceipt,
  MAX_AGENT_FILE_BYTES,
} from "../../src/core/contracts/agents.ts";
import { assertStepUp } from "../support/mcp-access.ts";

type Rpc = {
  result?: {
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
    content?: { type?: string; text: string; resource?: { mimeType: string; blob: string } }[];
    tools?: { name: string; annotations?: { readOnlyHint?: boolean } }[];
  };
  error?: unknown;
};
async function rpc(response: Response): Promise<Rpc> {
  const raw = await response.text();
  return JSON.parse(raw.match(/^data: (.+)$/m)?.[1] || raw) as Rpc;
}
async function data(response: Response) {
  assert.equal(response.status, 200);
  const body = await rpc(response);
  assert.ok(!body.error && !body.result?.isError, JSON.stringify(body));
  return body.result!.structuredContent!;
}
async function failure(response: Response) {
  assert.equal(response.status, 200);
  const body = await rpc(response);
  assert.ok(body.result?.isError, JSON.stringify(body));
  return body.result!.content?.[0]?.text ?? "";
}

test("agent file tools require separate files:read consent, owned IDs and bounded reads", async () => {
  const t = await createTestApp(),
    originalFetch = globalThis.fetch;
  try {
    const a = await t.signUp("agent-files@example.test", "File Reader");
    const b = await t.signUp("agent-files-foreign@example.test", "Other Files");
    const db = createDb(t.env.DB);
    const draftWithFiles = async (cookie: string, files: { name: string; bytes: Uint8Array }[]) => {
      const boxes = (await (await t.request("/api/mailboxes", { cookie })).json()) as {
        mailboxes: { id: string }[];
      };
      const draft = (await (
        await t.request("/api/mail/drafts", {
          cookie,
          method: "POST",
          body: JSON.stringify({
            requestId: crypto.randomUUID(),
            mailboxId: boxes.mailboxes[0]!.id,
            to: "recipient@example.test",
            subject: "Files",
            text: "Attached.",
          }),
        })
      ).json()) as { message: { id: string } };
      const ids: string[] = [];
      for (const file of files) {
        const uploaded = await t.request(`/api/mail/${draft.message.id}/attachments`, {
          cookie,
          method: "POST",
          body: JSON.stringify({
            filename: file.name,
            type: "application/octet-stream",
            content: Buffer.from(file.bytes).toString("base64"),
          }),
        });
        assert.equal(uploaded.status, 201, await uploaded.clone().text());
        ids.push(((await uploaded.json()) as { attachment: { id: string } }).attachment.id);
      }
      return { mailId: draft.message.id, ids, boxId: boxes.mailboxes[0]!.id };
    };
    const small = Uint8Array.from({ length: 300 }, (_, i) => (i * 7) % 256);
    const own = await draftWithFiles(a.cookie, [
      { name: "small.bin", bytes: small },
      { name: "large.bin", bytes: new Uint8Array(MAX_AGENT_FILE_BYTES + 1) },
    ]);
    const foreign = await draftWithFiles(b.cookie, [
      { name: "foreign.bin", bytes: new Uint8Array(4) },
    ]);
    const [ownedBox] = await db.select().from(mailbox).where(eq(mailbox.id, own.boxId));
    const orgId = ownedBox!.organizationId;
    const [foreignBox] = await db.select().from(mailbox).where(eq(mailbox.id, foreign.boxId));
    const [ownMember] = await db.select().from(member).where(eq(member.organizationId, orgId));
    const clientId = "files-client",
      grantId = crypto.randomUUID(),
      now = new Date();
    const auth = createAuth(db, {
      appName: "senlo",
      baseURL: "https://app.test",
      secret: t.env.BETTER_AUTH_SECRET,
    });
    await auth.$context;
    // Even development OAuth grants are bound to a real server-selected session.
    // Keep these scope/ownership fixtures on their existing development policy.
    const currentSession = await auth.api.getSession({
      headers: new Headers({ cookie: a.cookie }),
      query: { disableCookieCache: true },
    });
    assert.ok(currentSession);
    assert.equal(currentSession.user.id, ownMember!.userId);
    await db.insert(oauthClient).values({
      id: crypto.randomUUID(),
      clientId,
      name: "Files",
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
    const send = (bearer: string, method: string, params: unknown) =>
      t.request("/api/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${bearer}`,
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-11-25",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
    const call = (bearer: string, name: string, args: unknown) =>
      send(bearer, "tools/call", { name, arguments: args });
    const listArgs = { organizationId: orgId, id: own.mailId };
    const readArgs = { ...listArgs, attachmentId: own.ids[0] };

    // Existing mail:read consent does not acquire file reads, even with a forged claim.
    for (const bearer of [await token("mail:read"), await token("mail:read files:read")]) {
      for (const [name, args] of [
        ["list_email_files", listArgs],
        ["read_email_file", readArgs],
      ] as const) {
        await assertStepUp(await call(bearer, name, args), "files:read");
      }
    }

    await db
      .update(oauthConsent)
      .set({ scopes: ["mail:read", "files:read"] })
      .where(eq(oauthConsent.id, grantId));
    const files = await token("files:read");
    const listed = (await rpc(await send(files, "tools/list", {}))).result?.tools ?? [];
    for (const name of ["list_email_files", "read_email_file"])
      assert.equal(listed.find((tool) => tool.name === name)?.annotations?.readOnlyHint, true);
    // files:read alone does not grant message bodies.
    await assertStepUp(await call(files, "read_email", listArgs), "mail:read");

    const page = agentFileList.parse(await data(await call(files, "list_email_files", listArgs)));
    assert.deepEqual(
      page.attachments.map((file) => [file.id, file.filename, file.size]),
      [
        [own.ids[0], "small.bin", 300],
        [own.ids[1], "large.bin", MAX_AGENT_FILE_BYTES + 1],
      ],
    );
    assert.match(page.url, /workspace=.*&mail=/);
    const raw = JSON.stringify(page);
    assert.ok(!raw.includes("objectKey") && !raw.includes("sha256") && !raw.includes("Attached."));

    // Bytes travel once, as an embedded resource; structured content is metadata only.
    const readBody = await rpc(await call(files, "read_email_file", readArgs));
    assert.ok(!readBody.result?.isError, JSON.stringify(readBody));
    const read = agentFileReceipt.parse(readBody.result!.structuredContent);
    assert.equal(read.attachment.id, own.ids[0]);
    assert.ok(!("content" in readBody.result!.structuredContent!));
    const embedded = readBody.result!.content!.find((item) => item.type === "resource")!.resource!;
    assert.deepEqual(new Uint8Array(Buffer.from(embedded.blob, "base64")), small);
    assert.equal(embedded.mimeType, read.attachment.type);
    assert.equal(read.embedded, true);

    // The download link serves the exact bytes without cookies, a token or an Origin,
    // for a few minutes, as opaque never-cached bytes (ADR 0261).
    assert.match(read.download.url, /^https?:\/\/[^/]+\/api\/agent-files\?link=[\w-]+\.[\w-]{43}$/);
    const expiresIn = Date.parse(read.download.expiresAt) - Date.now();
    assert.ok(expiresIn > 4 * 60_000 && expiresIn <= 5 * 60_000, String(expiresIn));
    const curl = (url: string, headers: Record<string, string> = {}) =>
      t.app.request(url, { headers }, t.env);
    const downloaded = await curl(read.download.url);
    assert.equal(downloaded.status, 200, await downloaded.clone().text());
    assert.deepEqual(new Uint8Array(await downloaded.arrayBuffer()), small);
    assert.equal(downloaded.headers.get("content-type"), "application/octet-stream");
    assert.match(downloaded.headers.get("cache-control") ?? "", /no-store/);
    assert.equal(downloaded.headers.get("x-content-type-options"), "nosniff");
    assert.match(
      downloaded.headers.get("content-disposition") ?? "",
      /^attachment; filename="small\.bin"/,
    );
    assert.match(downloaded.headers.get("content-security-policy") ?? "", /sandbox/);
    const ranged = await curl(read.download.url, { range: "bytes=0-9" });
    const rangedBytes = new Uint8Array(await ranged.arrayBuffer());
    assert.deepEqual(rangedBytes, ranged.status === 206 ? small.slice(0, 10) : small);

    // Tampered, foreign-installation and expired links are refused alike.
    const [, payload, signature] = /\/api\/agent-files\?link=([\w-]+)\.([\w-]+)$/.exec(
      read.download.url,
    )!;
    const refused = async (path: string) => {
      const response = await curl(`https://app.test${path}`);
      assert.equal(response.status, 404);
      assert.match(await response.text(), /expired or was revoked/);
    };
    const claims = JSON.parse(Buffer.from(payload!, "base64url").toString()) as AgentFileLink;
    const swapped = Buffer.from(JSON.stringify({ ...claims, attachmentId: own.ids[1] })).toString(
      "base64url",
    );
    await refused(`/api/agent-files?link=${swapped}.${signature}`);
    await refused(`/api/agent-files?link=${payload}.${"A".repeat(43)}`);
    await refused("/api/agent-files?link=not-a-link");
    await refused("/api/agent-files");
    const foreignKey = await agentFileLinkPath({ BETTER_AUTH_SECRET: "x".repeat(40) }, claims);
    await refused(foreignKey!.path);
    const stale = await agentFileLinkPath(t.env, claims, Date.now() - 5 * 60_000 - 1);
    await refused(stale!.path);
    const fresh = await agentFileLinkPath(t.env, claims);
    assert.equal((await curl(`https://app.test${fresh!.path}`)).status, 200);

    // Oversized files are refused from metadata without reading R2 bytes.
    const bucket = t.env.MAIL_FILES!,
      get = bucket.get.bind(bucket);
    let reads = 0;
    bucket.get = ((...args: Parameters<R2Bucket["get"]>) => {
      reads++;
      return get(...args);
    }) as R2Bucket["get"];
    const bigBody = await rpc(
      await call(files, "read_email_file", { ...listArgs, attachmentId: own.ids[1] }),
    );
    assert.equal(reads, 0);
    bucket.get = get;
    const big = agentFileReceipt.parse(bigBody.result!.structuredContent);
    assert.equal(big.embedded, false);
    assert.ok(!bigBody.result!.content!.some((item) => item.type === "resource"));
    // Larger files are not embedded but still download through the link.
    const bigDownload = await curl(big.download.url);
    assert.equal(bigDownload.status, 200);
    assert.equal((await bigDownload.arrayBuffer()).byteLength, MAX_AGENT_FILE_BYTES + 1);

    // Foreign messages and attachments stay private behind owned IDs.
    assert.match(
      await failure(await call(files, "list_email_files", { ...listArgs, id: foreign.mailId })),
      /not found/i,
    );
    assert.match(
      await failure(
        await call(files, "read_email_file", { ...listArgs, attachmentId: foreign.ids[0] }),
      ),
      /not found/i,
    );
    assert.match(
      await failure(
        await call(files, "list_email_files", {
          organizationId: foreignBox!.organizationId,
          id: foreign.mailId,
        }),
      ),
      /access revoked/,
    );
    // A link rechecks consent, membership and the session on every download.
    const linkUrl = read.download.url;
    const linkPath = new URL(linkUrl).pathname + new URL(linkUrl).search;
    assert.equal((await curl(linkUrl)).status, 200);
    await db
      .update(oauthConsent)
      .set({ scopes: ["mail:read"] })
      .where(eq(oauthConsent.id, grantId));
    await refused(linkPath);
    await db
      .update(oauthConsent)
      .set({ scopes: ["mail:read", "files:read"] })
      .where(eq(oauthConsent.id, grantId));
    await db.update(oauthClient).set({ disabled: true }).where(eq(oauthClient.clientId, clientId));
    await refused(linkPath);
    await db.update(oauthClient).set({ disabled: false }).where(eq(oauthClient.clientId, clientId));
    assert.equal((await curl(linkUrl)).status, 200);

    // Membership is rechecked on every call.
    await db.delete(member).where(eq(member.id, ownMember!.id));
    assert.match(await failure(await call(files, "list_email_files", listArgs)), /access revoked/);
    await refused(linkPath);
    await db.insert(member).values(ownMember!);
    assert.equal((await curl(linkUrl)).status, 200);
    // Signing out ends the session the link was issued under.
    await db.delete(session).where(eq(session.id, currentSession.session.id));
    await refused(linkPath);
  } finally {
    globalThis.fetch = originalFetch;
    await t.dispose();
  }
});
