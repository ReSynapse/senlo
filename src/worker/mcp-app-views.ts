import type { McpServer } from "@modelcontextprotocol/server";
import type { AgentToolName } from "../core/agent-tools.ts";

/** MCP Apps (`io.modelcontextprotocol/ui`, spec 2026-01-26): inline cards in ChatGPT and
 * Claude for tool results (ADR 0170). The card reads only the host's tool input/result
 * messages, has no network access and renders email text as text nodes. Change the
 * version in the URI whenever the HTML changes, because hosts cache resources by URI. */
export const MCP_APP_MIME = "text/html;profile=mcp-app";
export const MCP_APP_CARD_URI = "ui://senlo/card-v1.html";

const CARD_TOOLS = new Set<AgentToolName>([
  "search_emails",
  "create_draft",
  "edit_draft",
  "list_events",
  "read_event",
  "create_event",
  "edit_event",
]);

export const mcpAppToolMeta = (tool: AgentToolName) =>
  CARD_TOOLS.has(tool) ? { ui: { resourceUri: MCP_APP_CARD_URI } } : {};

// Default CSP: no connect, script, style or frame origins beyond the inline document.
const resourceMeta = {
  ui: { csp: { connectDomains: [], resourceDomains: [] }, prefersBorder: true },
};

export function registerMcpAppViews(server: McpServer, origin: string) {
  const html = mcpAppCardHtml(origin);
  server.registerResource(
    "senlo-card",
    MCP_APP_CARD_URI,
    {
      title: "ReSynapse Mail card",
      description: "Shows messages, drafts and events with links to review them in ReSynapse Mail.",
      mimeType: MCP_APP_MIME,
      _meta: resourceMeta,
    },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: MCP_APP_MIME, text: html, _meta: resourceMeta }],
    }),
  );
}

/** Links open only on this deployment's origin; tool results never choose another target. */
export function mcpAppCardHtml(origin: string) {
  const allowed = JSON.stringify(new URL(origin).origin).replaceAll("<", "\\u003c");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ReSynapse Mail</title>
<style>
:root {
  color-scheme: light dark;
  --s-ink: var(--color-text-primary, #1d1b26);
  --s-muted: var(--color-text-secondary, #6a6678);
  --s-line: var(--color-border-primary, #e7e5ee);
  --s-accent: #4b32c3;
  --s-on-accent: #fff;
  --s-draft: #faf9ff;
  --s-draft-edge: #8f7de6;
  --s-row: #f7f6fa;
  font: 14px/1.45 var(--font-sans, system-ui, -apple-system, "Segoe UI", sans-serif);
  color: var(--s-ink);
}
:root[data-theme="dark"] {
  --s-ink: var(--color-text-primary, #ecebf2);
  --s-muted: var(--color-text-secondary, #a29eb2);
  --s-line: var(--color-border-primary, #2f2c3a);
  --s-accent: #a99bf0;
  --s-on-accent: #1d1b26;
  --s-draft: #1f1b33;
  --s-row: #1c1a23;
}
* { box-sizing: border-box; }
body { margin: 0; padding: 14px 16px; background: transparent; }
h1 { font-size: 15px; font-weight: 600; margin: 0 0 2px; }
p { margin: 0; }
.muted { color: var(--s-muted); font-size: 13px; }
.draft { background: var(--s-draft); border-left: 3px solid var(--s-draft-edge); border-radius: 12px; padding: 12px 14px; }
.meta { display: grid; grid-template-columns: max-content 1fr; gap: 2px 10px; margin: 8px 0; font-size: 13px; }
.meta dt { color: var(--s-muted); }
.meta dd { margin: 0; overflow-wrap: anywhere; }
.body { white-space: pre-wrap; overflow-wrap: anywhere; display: -webkit-box; -webkit-line-clamp: 6; -webkit-box-orient: vertical; overflow: hidden; margin: 8px 0 12px; }
button { font: inherit; cursor: pointer; }
.primary { background: var(--s-accent); color: var(--s-on-accent); border: 0; border-radius: 999px; padding: 7px 14px; font-weight: 600; }
.primary:focus-visible, .row:focus-visible { outline: 2px solid var(--s-accent); outline-offset: 2px; }
ul { list-style: none; margin: 8px 0 0; padding: 0; display: grid; gap: 4px; }
.row { display: grid; grid-template-columns: 1fr auto; gap: 0 12px; width: 100%; text-align: left; color: inherit; background: transparent; border: 0; border-radius: 10px; padding: 8px 10px; }
.row:hover { background: var(--s-row); }
.row .who { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.row.unread .who::before { content: ""; display: inline-block; width: 7px; height: 7px; border-radius: 50%; background: var(--s-accent); margin-right: 6px; vertical-align: middle; }
.row .when { color: var(--s-muted); font-size: 12px; }
.row .line { grid-column: 1 / -1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--s-muted); font-size: 13px; }
.row .line strong { color: var(--s-ink); font-weight: 500; }
.event { display: grid; gap: 2px; }
.event + .event { margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--s-line); }
.actions { margin-top: 10px; }
.link { color: var(--s-accent); background: none; border: 0; padding: 0; text-decoration: underline; }
</style>
</head>
<body>
<main id="root" aria-live="polite"><p class="muted">Loading…</p></main>
<script>
(() => {
  const ORIGIN = ${allowed};
  const root = document.getElementById("root");
  let input = null, result = null, locale, nextId = 1;
  const pending = new Map();
  const send = (message) => window.parent.postMessage({ jsonrpc: "2.0", ...message }, "*");
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    send({ id, method, params });
  });
  const notify = (method, params) => send({ method, params });

  function applyContext(context) {
    if (!context) return;
    if (context.theme === "dark" || context.theme === "light") document.documentElement.dataset.theme = context.theme;
    if (typeof context.locale === "string") locale = context.locale;
    const variables = context.styles && context.styles.variables;
    if (variables && typeof variables === "object")
      for (const [name, value] of Object.entries(variables))
        if (name.startsWith("--") && typeof value === "string") document.documentElement.style.setProperty(name, value);
  }
  function el(tag, props, ...children) {
    const node = document.createElement(tag);
    if (props) for (const [key, value] of Object.entries(props)) {
      if (key === "class") node.className = value;
      else if (key === "onclick") node.addEventListener("click", value);
      else node.setAttribute(key, value);
    }
    for (const child of children) if (child != null && child !== false) node.append(child);
    return node;
  }
  const text = (value, limit = 400) => typeof value === "string" ? value.slice(0, limit) : "";
  function safeUrl(value) {
    try {
      const url = new URL(value);
      return url.origin === ORIGIN ? url.href : null;
    } catch { return null; }
  }
  function open(value) {
    const url = safeUrl(value);
    if (!url) return;
    request("ui/open-link", { url }).catch(() => {
      root.append(el("p", { class: "muted" }, "Open this link in ReSynapse Mail: ", url));
    });
  }
  function when(iso, timeZone, withTime = true) {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return "";
    const options = withTime ? { dateStyle: "medium", timeStyle: "short" } : { month: "short", day: "numeric" };
    try { return new Intl.DateTimeFormat(locale, { ...options, timeZone }).format(date); }
    catch { return new Intl.DateTimeFormat(locale, options).format(date); }
  }
  function errorMessage(value) {
    const raw = value && value.content && value.content[0] && value.content[0].text;
    try { return text(JSON.parse(raw).error.message); } catch { return "ReSynapse Mail couldn't complete this."; }
  }

  function draftCard(operation) {
    const args = input || {};
    const fields = [["To", args.to], ["Cc", args.cc], ["Subject", args.subject]]
      .filter(([, value]) => typeof value === "string" && value.trim());
    const meta = el("dl", { class: "meta" });
    for (const [label, value] of fields) meta.append(el("dt", null, label), el("dd", null, text(value, 600)));
    const available = operation.available !== false;
    return el("section", { class: "draft", "aria-label": "Draft" },
      el("h1", null, operation.kind === "edit" ? "Draft updated" : "Draft ready for you"),
      el("p", { class: "muted" }, available ? "Nothing is sent until you press Send in ReSynapse Mail." : "This draft changed or is gone. Open ReSynapse Mail to check it."),
      fields.length ? meta : null,
      typeof args.text === "string" && args.text.trim() ? el("p", { class: "body" }, text(args.text, 2000)) : null,
      safeUrl(operation.url) ? el("button", { class: "primary", type: "button", onclick: () => open(operation.url) }, available ? "Review in ReSynapse Mail" : "Open ReSynapse Mail") : null,
    );
  }
  function mailList(page) {
    const messages = Array.isArray(page.messages) ? page.messages : [];
    if (!messages.length) return el("p", { class: "muted" }, "No messages match.");
    const list = el("ul");
    for (const message of messages) {
      const who = text(message.senderName) || text(message.from) || "Unknown sender";
      list.append(el("li", null, el("button", {
        class: message.unread ? "row unread" : "row", type: "button",
        "aria-label": "Open " + (text(message.subject) || "message") + " from " + who,
        onclick: () => open(message.url),
      },
        el("span", { class: "who" }, who),
        el("span", { class: "when" }, when(message.receivedAt, undefined, false)),
        el("span", { class: "line" }, el("strong", null, text(message.subject) || "(no subject)"), " ", text(message.preview, 240)),
      )));
    }
    return el("section", { "aria-label": "Messages" },
      el("p", { class: "muted" }, messages.length + (messages.length === 1 ? " message" : " messages") + (page.nextCursor ? ", more available" : "")),
      list);
  }
  function eventBlock(event) {
    return el("article", { class: "event" },
      el("h1", null, text(event.title) || "Untitled event"),
      el("p", null, when(event.start, event.timezone) + " – " + when(event.end, event.timezone)),
      text(event.location) ? el("p", { class: "muted" }, text(event.location)) : null,
      safeUrl(event.url) ? el("div", { class: "actions" }, el("button", { class: "link", type: "button", onclick: () => open(event.url) }, "Open in ReSynapse Mail")) : null,
    );
  }
  function render() {
    if (!result) return;
    const data = result.structuredContent || {};
    let view;
    if (result.isError) view = el("p", { class: "muted" }, errorMessage(result));
    else if (data.operation) view = draftCard(data.operation);
    else if (Array.isArray(data.messages)) view = mailList(data);
    else if (data.event) view = eventBlock(data.event);
    else if (Array.isArray(data.events)) view = data.events.length
      ? el("section", { "aria-label": "Events" }, ...data.events.slice(0, 20).map(eventBlock))
      : el("p", { class: "muted" }, "No events match.");
    else view = el("p", { class: "muted" }, "Done.");
    root.replaceChildren(view);
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window.parent) return;
    const message = event.data;
    if (!message || message.jsonrpc !== "2.0") return;
    if (message.id !== undefined && !message.method) {
      const waiting = pending.get(message.id);
      if (!waiting) return;
      pending.delete(message.id);
      if (message.error) waiting.reject(message.error); else waiting.resolve(message.result);
      return;
    }
    const params = message.params || {};
    if (message.method === "ui/notifications/tool-input") { input = params.arguments || null; render(); }
    else if (message.method === "ui/notifications/tool-result") { result = params; render(); }
    else if (message.method === "ui/notifications/host-context-changed") { applyContext(params); render(); }
    else if (message.method === "ui/notifications/tool-cancelled") root.replaceChildren(el("p", { class: "muted" }, "Cancelled."));
    else if (message.id !== undefined && message.method === "ui/resource-teardown") send({ id: message.id, result: {} });
    else if (message.id !== undefined) send({ id: message.id, error: { code: -32601, message: "Method not found" } });
  });
  // Report the content's own size: the document's scroll size grows with the frame.
  new ResizeObserver(() => {
    const box = document.body.getBoundingClientRect();
    notify("ui/notifications/size-changed", { width: Math.ceil(box.width), height: Math.ceil(box.height) });
  }).observe(document.body);
  request("ui/initialize", {
    protocolVersion: "2026-01-26",
    appInfo: { name: "ReSynapse Mail", version: "1" },
    clientInfo: { name: "ReSynapse Mail", version: "1" },
    appCapabilities: {},
    capabilities: {},
  }).then((initialized) => {
    applyContext(initialized && initialized.hostContext);
    notify("ui/notifications/initialized", {});
  }, () => notify("ui/notifications/initialized", {}));
})();
</script>
</body>
</html>`;
}
