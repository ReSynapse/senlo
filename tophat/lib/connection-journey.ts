import { randomBytes } from "node:crypto";
import { expect } from "@playwright/test";
import { defineFlow } from "./flow.ts";
import { oauthAuthorization, oauthCallback, registerOAuthClient } from "./oauth-client.ts";
import { openSetting } from "./settings-menu.ts";

export function connectionJourney(metadataClient?: { id: string; name: string }) {
  const clientName = metadataClient?.name ?? "Senlo journey assistant";
  return defineFlow({
    name: metadataClient ? "cimd-connection" : "oauth-connection",
    description:
      "Create an account during an agent connection, review and deny/approve access, refresh a real token, and disconnect it.",
    expected: {
      // A changed signed request is refused when its registered details load.
      responses: [{ status: 400, path: /^\/api\/auth\/oauth2\/consent-details$/ }],
      console: [/status of 400.*\/api\/auth\/oauth2\/consent/],
    },
    async run({ page, step, uniqueEmail, baseUrl, note }) {
      // The CIMD fixture's published metadata keeps its original scope list.
      const scopes =
          "openid profile offline_access profile:read mail:read mail:draft mail:manage categories:manage" +
          (metadataClient ? "" : " files:read"),
        email = uniqueEmail("oauth"),
        password = "tophat-password-1234";
      if (metadataClient) {
        const discovery = await fetch(baseUrl + "/.well-known/oauth-authorization-server/api/auth");
        expect(discovery.status).toBe(200);
        const metadata = (await discovery.json()) as {
          client_id_metadata_document_supported?: boolean;
        };
        expect(metadata.client_id_metadata_document_supported).toBe(true);
      }
      const clientId =
        metadataClient?.id ?? (await registerOAuthClient(baseUrl, clientName, scopes));
      let returned: URL | null = null;
      await page.route(oauthCallback + "**", async (route) => {
        returned = new URL(route.request().url());
        await route.fulfill({
          contentType: "text/html",
          body: "<!doctype html><title>Connection result</title><h1>Connection decision received</h1>",
        });
      });
      const first = oauthAuthorization(baseUrl, clientId, scopes);
      await step("account creation keeps the agent connection request", async () => {
        await page.goto(first.url);
        await expect(page.getByRole("heading", { name: "Sign in", exact: true })).toBeVisible();
        const signedQuery = new URL(page.url()).search;
        await page.getByRole("link", { name: "Create an account", exact: true }).click();
        expect(new URL(page.url()).search).toBe(signedQuery);
        await page.getByRole("main").getByRole("link", { name: "Sign in", exact: true }).click();
        expect(new URL(page.url()).search).toBe(signedQuery);
        await page.getByRole("link", { name: "Create an account", exact: true }).click();
        await page.getByLabel("Name", { exact: true }).fill("Agent Connection Tester");
        await page.getByLabel("Email", { exact: true }).fill(email);
        await page.getByLabel("Password", { exact: true }).fill(password);
        await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
        await page.getByRole("button", { name: "Create account", exact: true }).click();
        await expect(
          page.getByRole("heading", { name: "Connect to ReSynapse Mail", exact: true }),
        ).toBeVisible();
        await expect(page.getByText(clientName, { exact: true })).toBeVisible();
        if (metadataClient)
          await expect(page.getByText(`Identified by ${clientId}`, { exact: true })).toBeVisible();
        else await expect(page.getByText("Unverified", { exact: true })).toBeVisible();
        await expect(
          page.getByText("Read your name and recovery email", { exact: true }),
        ).toBeVisible();
        await expect(
          page.getByText("Create drafts for your review", { exact: true }),
        ).toBeVisible();
        await expect(
          page.getByText("Organize messages, classify email and edit drafts", { exact: true }),
        ).toBeVisible();
        await expect(
          page.getByText("Create, edit and remove email categories", { exact: true }),
        ).toBeVisible();
        if (!metadataClient)
          await expect(
            page.getByText("Read file attachments on your messages", { exact: true }),
          ).toBeVisible();
        await expect(page.getByRole("button", { name: "Deny", exact: true })).toBeEnabled();
      });
      await step("denying returns the client state and creates no connection", async () => {
        await page.getByRole("button", { name: "Deny", exact: true }).click();
        await expect(
          page.getByRole("heading", { name: "Connection decision received" }),
        ).toBeVisible();
        expect(returned!.searchParams.get("error")).toBe("access_denied");
        expect(returned!.searchParams.get("state")).toBe(first.state);
        expect(returned!.searchParams.has("code")).toBe(false);
        const grants = await page.request.get("/api/agent-grants");
        expect((await grants.json()).grants).toEqual([]);
      });
      await step("a changed signed request shows an error and grants no access", async () => {
        await page.goto(oauthAuthorization(baseUrl, clientId, scopes).url);
        await expect(page.getByRole("button", { name: "Allow access", exact: true })).toBeEnabled();
        const tampered = new URL(page.url());
        tampered.searchParams.set("scope", scopes + " calendar:manage");
        await page.goto(tampered.toString());
        // The registered details are fetched with the signed query, so a changed
        // request is refused before anything can be approved.
        await expect(page.getByRole("alert")).toContainText(
          "Restart the connection from your client",
        );
        await expect(page.getByRole("button", { name: "Allow access", exact: true })).toHaveCount(
          0,
        );
        expect((await (await page.request.get("/api/agent-grants")).json()).grants).toEqual([]);
      });
      const approved = oauthAuthorization(baseUrl, clientId, scopes);
      await step("a fresh request shows readable permissions in dark mode", async () => {
        await page.emulateMedia({ colorScheme: "dark" });
        await page.goto(approved.url);
        await expect(page.getByText(clientName, { exact: true })).toBeVisible();
        await expect(page.getByRole("button", { name: "Allow access", exact: true })).toBeEnabled();
        await page
          .getByRole("button", { name: "Allow access", exact: true })
          .scrollIntoViewIfNeeded();
        await expect(
          page.getByRole("button", { name: "Allow access", exact: true }),
        ).toBeInViewport();
        await expect(page.getByRole("button", { name: "Deny", exact: true })).toBeInViewport();
      });
      // Node fetch keeps disposable resource/refresh tokens out of browser traces and reports.
      const edgeClient = `198.19.${randomBytes(1)[0]}.${randomBytes(1)[0]}`;
      const exchange = (parameters: Record<string, string>) =>
        fetch(baseUrl + "/api/auth/oauth2/token", {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            origin: baseUrl,
            "cf-connecting-ip": edgeClient,
          },
          body: new URLSearchParams(parameters),
        });
      const profile = (token: string) =>
        fetch(baseUrl + "/api/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
            "mcp-protocol-version": metadataClient ? "2026-07-28" : "2025-11-25",
            ...(metadataClient ? { "mcp-method": "tools/call", "mcp-name": "get_profile" } : {}),
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "get_profile",
              arguments: {},
              ...(metadataClient
                ? {
                    _meta: {
                      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                      "io.modelcontextprotocol/clientCapabilities": {},
                      "io.modelcontextprotocol/clientInfo": {
                        name: "CIMD journey",
                        version: "1.0.0",
                      },
                    },
                  }
                : {}),
            },
          }),
        });
      let access = "",
        refresh = "",
        newAccess = "",
        newRefresh = "";
      await step("approval produces real scoped access and a refreshable connection", async () => {
        await page.getByRole("button", { name: "Allow access", exact: true }).click();
        await expect(
          page.getByRole("heading", { name: "Connection decision received" }),
        ).toBeVisible();
        expect(returned!.searchParams.get("state")).toBe(approved.state);
        const code = returned!.searchParams.get("code");
        expect(typeof code).toBe("string");
        const issued = await exchange({
          grant_type: "authorization_code",
          client_id: clientId,
          code: code!,
          code_verifier: approved.verifier,
          redirect_uri: oauthCallback,
          resource: baseUrl + "/api/mcp",
        });
        expect(issued.status).toBe(200);
        const data = (await issued.json()) as { access_token: string; refresh_token: string };
        access = data.access_token;
        refresh = data.refresh_token;
        const read = await profile(access);
        expect(read.status).toBe(200);
        const raw = await read.text();
        const result = JSON.parse(raw.match(/^data: (.+)$/m)?.[1] || raw) as {
          result: { isError?: boolean; structuredContent: { name: string; email: string } };
        };
        expect(result.result.isError).toBeUndefined();
        expect(result.result.structuredContent.name).toBe("Agent Connection Tester");
        expect(result.result.structuredContent.email).toBe(email);
        if (!metadataClient) {
          // Consented files:read reaches the tool; an unknown message stays private.
          const tool = async (name: string, args: Record<string, unknown>) => {
            const response = await fetch(baseUrl + "/api/mcp", {
              method: "POST",
              headers: {
                "content-type": "application/json",
                accept: "application/json, text/event-stream",
                authorization: `Bearer ${access}`,
                "mcp-protocol-version": "2025-11-25",
              },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name, arguments: args },
              }),
            });
            expect(response.status).toBe(200);
            const text = await response.text();
            return JSON.parse(text.match(/^data: (.+)$/m)?.[1] || text) as {
              result: { isError?: boolean; structuredContent?: Record<string, unknown> };
            };
          };
          const workspaces = (await tool("list_workspaces", {})).result.structuredContent!
            .workspaces as { id: string }[];
          const files = await tool("list_email_files", {
            organizationId: workspaces[0]!.id,
            id: "unknown-message",
          });
          expect(files.result.isError).toBe(true);
        }
        const refreshed = await exchange({
          grant_type: "refresh_token",
          client_id: clientId,
          refresh_token: refresh,
          resource: baseUrl + "/api/mcp",
        });
        expect(refreshed.status).toBe(200);
        const next = (await refreshed.json()) as { access_token: string; refresh_token: string };
        newAccess = next.access_token;
        newRefresh = next.refresh_token;
        expect((await profile(newAccess)).status).toBe(200);
        await page.goto("/app");
        await expect(
          page.getByRole("heading", { name: "Your inbox is empty", exact: true }),
        ).toBeVisible();
        await openSetting(page, "Agents");
        await expect(page.getByText(clientName, { exact: true })).toBeVisible();
        await expect(page.getByText(/Read your name and recovery email/)).toBeVisible();
        await page
          .getByRole("button", { name: `Disconnect ${clientName}`, exact: true })
          .scrollIntoViewIfNeeded();
        await expect(
          page.getByRole("button", { name: `Disconnect ${clientName}`, exact: true }),
        ).toBeInViewport();
      });
      await step("disconnect immediately blocks both access tokens and refresh", async () => {
        await page.getByRole("button", { name: `Disconnect ${clientName}`, exact: true }).click();
        const dialog = page.getByRole("dialog", { name: `Disconnect ${clientName}?`, exact: true });
        await expect(dialog).toBeVisible();
        expect((await profile(access)).status).toBe(200);
        await dialog.getByRole("button", { name: "Disconnect", exact: true }).click();
        await expect(page.getByText(`${clientName} disconnected.`, { exact: true })).toBeVisible();
        await expect(page.getByText("No connected agents yet.", { exact: true })).toBeVisible();
        expect((await profile(access)).status).toBe(401);
        expect((await profile(newAccess)).status).toBe(401);
        const revoked = await exchange({
          grant_type: "refresh_token",
          client_id: clientId,
          refresh_token: newRefresh,
          resource: baseUrl + "/api/mcp",
        });
        expect(revoked.status).toBe(400);
        expect(((await revoked.json()) as { error: string }).error).toBe("invalid_grant");
      });
      note(
        metadataClient
          ? "Real local Worker-to-container CIMD discovery using the labeled development metadata fixture, signed consent, S256 PKCE, resource tokens, refresh and UI disconnect. No DCR registration is used. The callback is intercepted locally; hosted ChatGPT and hosted container routing remain unverified."
          : "Real local Better Auth registration, signed consent, S256 PKCE, resource tokens, refresh and UI disconnect. The callback is intercepted locally; no external client is contacted. Hosted ChatGPT remains unverified.",
      );
    },
  });
}
