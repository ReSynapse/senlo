import { randomUUID } from "node:crypto";
import { expect } from "../lib/expect.ts";
import { defineFlow } from "../lib/flow.ts";
import { oauthAuthorization, oauthCallback, registerOAuthClient } from "../lib/oauth-client.ts";

const HOST = "https://chat-host.example.test/conversation";
type Rpc = {
  result?: {
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
    contents?: { text: string; mimeType: string }[];
    tools?: { name: string; title?: string; _meta?: { ui?: { resourceUri?: string } } }[];
    _meta?: Record<string, unknown>;
  };
};
type Card = { label: string; input: unknown; result: unknown };

/** A minimal MCP Apps host (spec 2026-01-26): one sandboxed iframe per tool result, answering
 * ui/initialize, then sending the tool input and result. Opened links are recorded, not followed. */
function hostPage(html: string, cards: Card[], theme: "light" | "dark") {
  const json = (value: unknown) => JSON.stringify(value).replaceAll("<", "\\u003c");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Chat host</title>
<style>body{margin:0;padding:24px;font:15px system-ui;background:${theme === "dark" ? "#1f1f1f" : "#f4f4f4"};color:${theme === "dark" ? "#eee" : "#222"}}
section{max-width:640px;margin:0 auto 20px}p{margin:0 0 8px;opacity:.75}
iframe{display:block;width:100%;border:1px solid ${theme === "dark" ? "#3a3a3a" : "#ddd"};border-radius:14px;background:${theme === "dark" ? "#262626" : "#fff"};height:60px}</style></head>
<body><main></main><script>
const html = ${json(html)}, cards = ${json(cards)}, theme = ${json(theme)};
window.openedLinks = [];
const main = document.querySelector("main");
for (const card of cards) {
  const section = document.createElement("section");
  const label = document.createElement("p");
  label.textContent = card.label;
  const frame = document.createElement("iframe");
  frame.title = card.label;
  frame.setAttribute("sandbox", "allow-scripts");
  frame.srcdoc = html;
  section.append(label, frame);
  main.append(section);
  window.addEventListener("message", (event) => {
    if (event.source !== frame.contentWindow) return;
    const message = event.data, reply = (body) => frame.contentWindow.postMessage({ jsonrpc: "2.0", id: message.id, ...body }, "*");
    if (message.method === "ui/initialize")
      reply({ result: { protocolVersion: "2026-01-26", hostInfo: { name: "tophat-host", version: "1" }, hostCapabilities: { openLinks: {} }, hostContext: { theme, locale: "en-GB", displayMode: "inline" } } });
    else if (message.method === "ui/notifications/initialized") {
      frame.contentWindow.postMessage({ jsonrpc: "2.0", method: "ui/notifications/tool-input", params: { arguments: card.input } }, "*");
      frame.contentWindow.postMessage({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: card.result }, "*");
    } else if (message.method === "ui/open-link") { window.openedLinks.push(message.params.url); reply({ result: {} }); }
    else if (message.method === "ui/notifications/size-changed") frame.style.height = message.params.height + "px";
  });
}
</script></body></html>`;
}

export default defineFlow({
  name: "mcp-app-cards",
  description:
    "A connected chat assistant gets titled tools, a permission step-up, and inline ReSynapse Mail cards for search, a staged draft and an event; the card opens ReSynapse Mail's own review link and never sends.",
  async run({ page, step, uniqueEmail, baseUrl, note }) {
    const scopes = "openid profile offline_access mail:read mail:draft calendar:read";
    const clientId = await registerOAuthClient(baseUrl, "Chat assistant", scopes);
    let returned: URL | null = null;
    await page.route(oauthCallback + "**", async (route) => {
      returned = new URL(route.request().url());
      await route.fulfill({
        contentType: "text/html",
        body: "<!doctype html><title>Connected</title><h1>Connected</h1>",
      });
    });
    let access = "";
    const mcp = async (method: string, params: unknown) => {
      const response = await fetch(baseUrl + "/api/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${access}`,
          "mcp-protocol-version": "2025-11-25",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      expect(response.status).toBe(200);
      const raw = await response.text();
      return JSON.parse(raw.match(/^data: (.+)$/m)?.[1] || raw) as Rpc;
    };
    const tool = (name: string, args: Record<string, unknown>) =>
      mcp("tools/call", { name, arguments: args });

    const request = oauthAuthorization(baseUrl, clientId, scopes);
    await step("a signed-in owner reviews the chat assistant's permissions", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Card Reviewer");
      await page.getByLabel("Email", { exact: true }).fill(uniqueEmail("mcp-cards"));
      await page.getByLabel("Password", { exact: true }).fill("tophat-password-1234");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account", exact: true }).click();
      await page.getByRole("button", { name: "Explore sample mail", exact: true }).click();
      await expect(page.getByRole("button", { name: /^Read / }).first()).toBeVisible();
      await page.goto(request.url);
      await expect(
        page.getByRole("heading", { name: "Connect to ReSynapse Mail", exact: true }),
      ).toBeVisible();
      await expect(page.getByText("Chat assistant", { exact: true })).toBeVisible();
    });

    await step("approving connects it with real scoped tokens", async () => {
      await page.getByRole("button", { name: "Allow access", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Connected" })).toBeVisible();
      // Node exchanges the code, keeping tokens out of browser traces and reports.
      const issued = await fetch(baseUrl + "/api/auth/oauth2/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: clientId,
          code: returned!.searchParams.get("code")!,
          code_verifier: request.verifier,
          redirect_uri: oauthCallback,
          resource: baseUrl + "/api/mcp",
        }),
      });
      expect(issued.status).toBe(200);
      access = ((await issued.json()) as { access_token: string }).access_token;
    });

    let html = "";
    const cards: Card[] = [];
    let workspace = "";
    await step(
      "tools carry titles and a card, and a missing permission asks to link again",
      async () => {
        // What both hosts read before registering: S256, public clients and RFC 9207 `iss`.
        const metadata = (await (
          await fetch(baseUrl + "/.well-known/oauth-authorization-server/api/auth")
        ).json()) as Record<string, unknown>;
        expect(metadata.code_challenge_methods_supported).toContain("S256");
        expect(metadata.token_endpoint_auth_methods_supported).toContain("none");
        expect(metadata.authorization_response_iss_parameter_supported).toBe(true);
        expect(typeof metadata.registration_endpoint).toBe("string");
        const listed = (await mcp("tools/list", {})).result!.tools!;
        expect(
          listed.every((entry) => typeof entry.title === "string" && entry.title.length > 0),
        ).toBe(true);
        expect(listed.find((entry) => entry.name === "create_draft")!._meta!.ui!.resourceUri).toBe(
          "ui://senlo/card-v1.html",
        );
        const read = (await mcp("resources/read", { uri: "ui://senlo/card-v1.html" })).result!
          .contents![0]!;
        expect(read.mimeType).toBe("text/html;profile=mcp-app");
        html = read.text;
        workspace = (
          (await tool("list_workspaces", {})).result!.structuredContent!.workspaces as {
            id: string;
          }[]
        )[0]!.id;
        // calendar:write was not approved: ChatGPT's linking prompt needs this result shape.
        const stepUp = (await tool("create_event", { organizationId: workspace })).result!;
        expect(stepUp.isError).toBe(true);
        const [challenge] = stepUp._meta!["mcp/www_authenticate"] as string[];
        expect(challenge).toMatch(/error="insufficient_scope"/);
        expect(challenge).toMatch(/scope="[^"]*calendar:write[^"]*"/);
        expect(challenge).toMatch(/scope="[^"]*mail:draft[^"]*"/);
        note(`Step-up challenge asks for: ${challenge!.match(/scope="([^"]+)"/)![1]}`);
      },
    );

    await step("search, draft and event results render as calm inline cards", async () => {
      const searchArgs = { organizationId: workspace };
      cards.push({
        label: "Assistant: here is your inbox",
        input: searchArgs,
        result: (await tool("search_emails", searchArgs)).result,
      });
      const mailbox = (
        (await tool("list_mailboxes", searchArgs)).result!.structuredContent!.mailboxes as {
          id: string;
        }[]
      )[0]!.id;
      const draftArgs = {
        organizationId: workspace,
        requestId: randomUUID(),
        mailboxId: mailbox,
        to: "Nina Park <nina@example.test>",
        subject: "Thursday walkthrough",
        text: 'Hi Nina,\n\nThursday at 10 works for me. <img src=x onerror="parent.hacked=1"> I will bring the notes.\n\nThanks',
        replyToId: null,
      };
      cards.push({
        label: "Assistant: I drafted a reply",
        input: draftArgs,
        result: (await tool("create_draft", draftArgs)).result,
      });
      const events = (await tool("list_events", { organizationId: workspace })).result!;
      cards.push({
        label: "Assistant: your calendar",
        input: { organizationId: workspace },
        result: events,
      });
      await page.route(HOST, (route) =>
        route.fulfill({ contentType: "text/html", body: hostPage(html, cards, "light") }),
      );
      // Tall enough that every card is painted in the full-page screenshot.
      await page.setViewportSize({ width: 1280, height: 1500 });
      await page.goto(HOST);
      const draft = page.frameLocator('iframe[title="Assistant: I drafted a reply"]');
      await expect(draft.getByRole("heading", { name: "Draft ready for you" })).toBeVisible();
      await expect(
        draft.getByText("Nothing is sent until you press Send in ReSynapse Mail."),
      ).toBeVisible();
      await expect(draft.getByText("Thursday walkthrough", { exact: true })).toBeVisible();
      // Draft text stays text: the markup shows literally and creates no element.
      await expect(draft.getByText(/<img src=x onerror=/)).toBeVisible();
      await expect(draft.locator("img")).toHaveCount(0);
      const inbox = page.frameLocator('iframe[title="Assistant: here is your inbox"]');
      await expect(inbox.getByRole("button", { name: /^Open .+ from / }).first()).toBeVisible();
      const calendar = page.frameLocator('iframe[title="Assistant: your calendar"]');
      const listedEvents = (events.structuredContent?.events ?? []) as { title: string }[];
      note(
        `list_events returned ${listedEvents.length} event(s); isError=${String(events.isError)}`,
      );
      if (listedEvents.length)
        await expect(calendar.getByRole("heading", { name: listedEvents[0]!.title })).toBeVisible();
      else await expect(calendar.getByText("No events match.")).toBeVisible();
      expect(
        await page.evaluate(() => (window as Window & { hacked?: number }).hacked),
      ).toBeUndefined();
    });

    let link = "";
    await step("Review in ReSynapse Mail asks the host to open the owned draft link", async () => {
      const draft = page.frameLocator('iframe[title="Assistant: I drafted a reply"]');
      await draft.getByRole("button", { name: "Review in ReSynapse Mail", exact: true }).click();
      await expect
        .poll(() =>
          page.evaluate(() => (window as Window & { openedLinks?: string[] }).openedLinks!.length),
        )
        .toBe(1);
      link = await page.evaluate(
        () => (window as Window & { openedLinks?: string[] }).openedLinks![0]!,
      );
      expect(new URL(link).origin).toBe(new URL(baseUrl).origin);
      expect(new URL(link).searchParams.get("workspace")).toBe(workspace);
    });

    await step("the event card opens its calendar entry", async () => {
      const frame = page.locator('iframe[title="Assistant: your calendar"]');
      await frame.scrollIntoViewIfNeeded();
      await page
        .frameLocator('iframe[title="Assistant: your calendar"]')
        .getByRole("button", { name: "Open in ReSynapse Mail", exact: true })
        .first()
        .click();
      await expect
        .poll(() =>
          page.evaluate(() => (window as Window & { openedLinks?: string[] }).openedLinks!.length),
        )
        .toBe(2);
      const opened = await page.evaluate(
        () => (window as Window & { openedLinks?: string[] }).openedLinks![1]!,
      );
      expect(new URL(opened).origin).toBe(new URL(baseUrl).origin);
      expect(new URL(opened).searchParams.get("event")).toBeTruthy();
    });

    await step("the same cards follow the host's dark theme", async () => {
      await page.unroute(HOST);
      await page.route(HOST, (route) =>
        route.fulfill({ contentType: "text/html", body: hostPage(html, cards, "dark") }),
      );
      await page.emulateMedia({ colorScheme: "dark" });
      // Tall enough that every card is painted in the full-page screenshot.
      await page.setViewportSize({ width: 1280, height: 1500 });
      await page.goto(HOST);
      await expect(
        page
          .frameLocator('iframe[title="Assistant: I drafted a reply"]')
          .getByRole("heading", { name: "Draft ready for you" }),
      ).toBeVisible();
      await page.emulateMedia({ colorScheme: "light" });
    });

    await step("the opened link lands on the draft for human review, unsent", async () => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto(link);
      const editor = page.getByRole("region", { name: "Edit draft", exact: true });
      await expect(editor.getByRole("textbox", { name: "Message", exact: true })).toHaveValue(
        /Thursday at 10 works for me/,
      );
      note("The card never sends: sending stays the Send button in ReSynapse Mail.");
    });

    await step(
      "a local app such as Claude Code may return on any port, and consent says so",
      async () => {
        // Registered port-less, as Claude Code's metadata declares; the request picks a port.
        const registered = await fetch(baseUrl + "/api/auth/oauth2/register", {
          method: "POST",
          headers: { "content-type": "application/json", origin: baseUrl },
          body: JSON.stringify({
            client_name: "Local coding agent",
            application_type: "native",
            redirect_uris: ["http://localhost/callback"],
            token_endpoint_auth_method: "none",
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            scope: "openid mail:read",
          }),
        });
        expect(registered.status).toBe(201);
        const local = ((await registered.json()) as { client_id: string }).client_id;
        const url = new URL(oauthAuthorization(baseUrl, local, "openid mail:read").url);
        url.searchParams.set("redirect_uri", "http://localhost:3118/callback");
        await page.goto(url.toString());
        await expect(page.getByText("Local coding agent", { exact: true })).toBeVisible();
        await expect(page.getByText("localhost:3118", { exact: true })).toBeVisible();
        await expect(page.getByText(/An app on this computer, such as Claude Code/)).toBeVisible();
      },
    );
  },
});
