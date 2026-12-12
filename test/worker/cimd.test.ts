import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { createMetadataServer } from "../../src/egress/server.ts";
import { createTestApp, mergeCookies, ORIGIN } from "../support/app.ts";
import { createDb } from "../../src/worker/db/client.ts";
import { oauthClient, oauthClientResource } from "../../src/worker/db/schema/index.ts";
import { eq } from "drizzle-orm";
import { assertStepUp } from "../support/mcp-access.ts";

const clientId = "https://agent.example.test/metadata.json",
  callback = "https://client.example.test/callback";
const scopes = "openid profile offline_access profile:read mail:read";

test("Docker-free preview does not advertise or invoke external client metadata discovery", async () => {
  let calls = 0;
  const t = await createTestApp(
    { FACTORY_PREVIEW: "1" },
    {
      metadataFetch: () => async () => {
        calls++;
        throw new Error("Preview attempted external metadata");
      },
    },
  );
  try {
    const issuer = await t.request("/.well-known/oauth-authorization-server/api/auth");
    assert.equal(issuer.status, 200);
    const metadata = (await issuer.json()) as { client_id_metadata_document_supported?: boolean };
    assert.notEqual(metadata.client_id_metadata_document_supported, true);
    assert.equal(calls, 0);
  } finally {
    await t.dispose();
  }
});
function authorize(id = clientId, redirect = callback) {
  const verifier = randomBytes(32).toString("base64url");
  return {
    verifier,
    query: new URLSearchParams({
      client_id: id,
      redirect_uri: redirect,
      response_type: "code",
      scope: scopes,
      state: randomBytes(16).toString("hex"),
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      resource: ORIGIN + "/api/mcp",
      prompt: "consent",
    }),
  };
}
async function redirected(response: Response) {
  if (response.status === 302) {
    assert.ok(response.headers.get("location"));
    return new URL(response.headers.get("location")!, ORIGIN);
  }
  assert.equal(response.status, 200, await response.clone().text());
  const data = (await response.json()) as { url: string };
  assert.equal(typeof data.url, "string");
  return new URL(data.url, ORIGIN);
}

async function fixture(
  run: (
    t: Awaited<ReturnType<typeof createTestApp>>,
    controls: {
      set(body: unknown, headers?: Record<string, string>, status?: number): void;
      count(): number;
      requestHeaders(): Headers;
    },
  ) => Promise<void>,
) {
  let body: unknown = {
      client_id: clientId,
      client_name: "Metadata journey assistant",
      redirect_uris: [callback],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: scopes,
    },
    headers = { "Content-Type": "application/json", "Cache-Control": "public, max-age=60" },
    status = 200,
    calls = 0,
    lastHeaders = new Headers();
  const server = createMetadataServer({
    transport: async (_input, init) => {
      calls++;
      lastHeaders = new Headers(init?.headers);
      return new Response(status === 304 ? null : JSON.stringify(body), { status, headers });
    },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const namespace = {
    getByName(name: string) {
      assert.equal(name, "metadata");
      return {
        fetch(request: Request) {
          return fetch(origin + "/resource", {
            method: "POST",
            headers: request.headers,
            body: request.body,
            duplex: "half",
            signal: request.signal,
            redirect: "manual",
          } as RequestInit);
        },
      };
    },
  } as unknown as DurableObjectNamespace;
  const t = await createTestApp({ CIMD_EGRESS: namespace });
  try {
    await run(t, {
      set(next, nextHeaders, nextStatus) {
        body = next;
        headers = {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
          ...nextHeaders,
        };
        status = nextStatus ?? 200;
      },
      count: () => calls,
      requestHeaders: () => lastHeaders,
    });
  } finally {
    await t.dispose();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("CIMD crosses the private gateway, persists provenance and issues consent-bound scoped access", async () => {
  const originalFetch = globalThis.fetch;
  await fixture(async (t, controls) => {
    try {
      const issuer = (await (
        await t.request("/.well-known/oauth-authorization-server/api/auth")
      ).json()) as { client_id_metadata_document_supported?: boolean };
      assert.equal(issuer.client_id_metadata_document_supported, true);
      const owner = await t.signUp("cimd-owner@example.test", "Metadata Owner");
      const request = authorize();
      const begin = await t.request("/api/auth/oauth2/authorize?" + request.query, {
        cookie: owner.cookie,
        headers: { accept: "text/html" },
      });
      const consent = await redirected(begin);
      assert.equal(consent.pathname, "/consent");
      const publicClient = await t.request(
        "/api/auth/oauth2/public-client?" + new URLSearchParams({ client_id: clientId }),
        { cookie: mergeCookies(owner.cookie, begin) },
      );
      assert.equal(publicClient.status, 200);
      assert.ok((await publicClient.text()).includes("Metadata journey assistant"));
      const [stored] = await createDb(t.env.DB)
        .select()
        .from(oauthClient)
        .where(eq(oauthClient.clientId, clientId));
      assert.equal(stored!.clientDiscoveryId, "cimd");
      assert.deepEqual(JSON.parse(stored!.clientCredentialsScopes as unknown as string), []);
      const approved = await t.request("/api/auth/oauth2/consent", {
        cookie: mergeCookies(owner.cookie, begin),
        method: "POST",
        body: JSON.stringify({ accept: true, oauth_query: consent.search.slice(1) }),
      });
      const returned = await redirected(approved);
      assert.equal(returned.searchParams.get("state"), request.query.get("state"));
      const exchange = await t.request("/api/auth/oauth2/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: clientId,
          redirect_uri: callback,
          code: returned.searchParams.get("code")!,
          code_verifier: request.verifier,
          resource: ORIGIN + "/api/mcp",
        }).toString(),
      });
      assert.equal(exchange.status, 200, await exchange.clone().text());
      const token = (await exchange.json()) as { access_token: string; refresh_token: string };
      globalThis.fetch = async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url === ORIGIN + "/api/auth/jwks")
          throw new Error("The MCP route fetched its own key set over HTTP.");
        return originalFetch(input, init);
      };
      const tool = (name: string) =>
        t.request("/api/mcp", {
          method: "POST",
          headers: {
            authorization: `Bearer ${token.access_token}`,
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": "2026-07-28",
            "mcp-method": "tools/call",
            "mcp-name": name,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name,
              arguments: {},
              _meta: {
                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientCapabilities": {},
                "io.modelcontextprotocol/clientInfo": { name: "CIMD test", version: "1.0.0" },
              },
            },
          }),
        });
      const profile = await tool("get_profile");
      assert.equal(profile.status, 200, await profile.clone().text());
      const raw = await profile.text(),
        output = JSON.parse(raw.match(/^data: (.+)$/m)?.[1] || raw) as {
          result: { structuredContent: { name: string } };
        };
      assert.equal(output.result.structuredContent.name, "Metadata Owner");
      // The SDK encodes the step-up for 2026-07-28, which requires a resultType.
      const stepUp = await assertStepUp(await tool("update_email"), "mail:manage");
      assert.equal(stepUp.resultType, "complete");
      assert.equal(controls.count(), 1, "fresh metadata must survive per-request auth creation");
      const grants = (await (
        await t.request("/api/agent-grants", { cookie: owner.cookie })
      ).json()) as { grants: { id: string }[] };
      assert.equal(
        (
          await t.request(`/api/agent-grants/${grants.grants[0]!.id}`, {
            cookie: owner.cookie,
            method: "DELETE",
          })
        ).status,
        200,
      );
      assert.equal((await tool("get_profile")).status, 401);
      assert.equal((await t.request("/api/cimd-egress")).status, 404);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test("CIMD rejects changed identity, missing MCP fields, unsafe redirects and machine privilege", async () => {
  await fixture(async (t, controls) => {
    const owner = await t.signUp("cimd-deny@example.test");
    const cases = [
      { client_id: "https://wrong.example.test/metadata.json" },
      { client_name: "Missing redirects" },
      { redirect_uris: ["https://client.example.test/callback"] },
      { client_name: "Empty redirect", redirect_uris: [] },
      {
        client_name: "Machine",
        redirect_uris: [callback],
        grant_types: ["client_credentials"],
        clientCredentialsScopes: ["mail:manage"],
      },
      {
        client_name: "Private keys",
        redirect_uris: [callback],
        token_endpoint_auth_method: "private_key_jwt",
        jwks: { keys: [{ kty: "RSA", n: "AA", e: "AQAB", d: "not-a-real-private-key" }] },
      },
    ];
    for (const [index, fields] of cases.entries()) {
      const id = `https://reject${index}.example.test/metadata.json`;
      controls.set({ client_id: id, token_endpoint_auth_method: "none", ...fields });
      const response = await t.request("/api/auth/oauth2/authorize?" + authorize(id).query, {
        cookie: owner.cookie,
      });
      assert.ok(response.status >= 400 || !(await response.text()).includes("/consent"));
      const rows = await createDb(t.env.DB)
        .select()
        .from(oauthClient)
        .where(eq(oauthClient.clientId, id));
      assert.equal(rows.length, 0);
    }
    const request = authorize("https://redirect.example.test/metadata.json");
    controls.set({}, { Location: "http://127.0.0.1/private" }, 302);
    const redirect = await t.request("/api/auth/oauth2/authorize?" + request.query, {
      cookie: owner.cookie,
    });
    assert.ok(redirect.status >= 400 || !(await redirect.text()).includes("/consent"));
    const count = controls.count();
    const privateRequest = await t.request(
      "/api/auth/oauth2/authorize?" + authorize("https://169.254.169.254/metadata.json").query,
      { cookie: owner.cookie },
    );
    assert.ok(privateRequest.status >= 400 || !(await privateRequest.text()).includes("/consent"));
    assert.equal(controls.count(), count);
  });
});

test("CIMD conditionally revalidates owned metadata and refuses failed or changed refreshes", async () => {
  await fixture(async (t, controls) => {
    const owner = await t.signUp("cimd-refresh@example.test");
    const metadata = {
      client_id: clientId,
      client_name: "Original assistant",
      redirect_uris: [callback],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: scopes,
    };
    controls.set(metadata, { "Cache-Control": "public, max-age=0", ETag: '"original"' });
    const begin = () =>
      t.request("/api/auth/oauth2/authorize?" + authorize().query, {
        cookie: owner.cookie,
        headers: { accept: "text/html" },
      });
    assert.equal((await redirected(await begin())).pathname, "/consent");
    controls.set(null, { "Cache-Control": "public, max-age=0", ETag: '"original"' }, 304);
    assert.equal((await redirected(await begin())).pathname, "/consent");
    assert.equal(controls.requestHeaders().get("if-none-match"), '"original"');
    assert.equal(controls.count(), 2);
    controls.set({ ...metadata, client_id: "https://replacement.example.test/metadata.json" });
    const rejected = await begin();
    assert.equal(rejected.status, 400);
    const [stored] = await createDb(t.env.DB)
      .select()
      .from(oauthClient)
      .where(eq(oauthClient.clientId, clientId));
    assert.equal(stored!.name, "Original assistant");
    assert.equal(stored!.clientDiscoveryId, "cimd");
    assert.equal(controls.count(), 3);
    assert.equal((await begin()).status, 429);
    assert.equal(controls.count(), 3, "failed fetch pacing survives per-request auth composition");
  });
});

test("a managed HTTPS client identifier cannot be taken over by discovered metadata", async () => {
  await fixture(async (t, controls) => {
    const owner = await t.signUp("cimd-managed@example.test");
    const db = createDb(t.env.DB);
    await db.insert(oauthClient).values({
      id: crypto.randomUUID(),
      clientId,
      name: "Managed assistant",
      disabled: false,
      // Better Auth's canonical adapter stores JSON columns as serialized JSON.
      redirectUris: JSON.stringify([callback]),
      tokenEndpointAuthMethod: "none",
      grantTypes: JSON.stringify(["authorization_code", "refresh_token"]),
      responseTypes: JSON.stringify(["code"]),
      scopes: JSON.stringify(scopes.split(" ")),
      requirePKCE: true,
    });
    await db.insert(oauthClientResource).values({
      id: crypto.randomUUID(),
      clientId,
      resourceId: ORIGIN + "/api/mcp",
    });
    const response = await t.request("/api/auth/oauth2/authorize?" + authorize().query, {
      cookie: owner.cookie,
      headers: { accept: "text/html" },
    });
    const destination = await redirected(response);
    assert.equal(
      destination.pathname,
      "/consent",
      destination.searchParams.get("error_description") ??
        destination.searchParams.get("error") ??
        "no consent",
    );
    assert.equal(controls.count(), 0);
    const [stored] = await db.select().from(oauthClient).where(eq(oauthClient.clientId, clientId));
    assert.equal(stored!.name, "Managed assistant");
    assert.equal(stored!.clientDiscoveryId, null);
  });
});
