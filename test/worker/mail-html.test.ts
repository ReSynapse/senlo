import { parseDocument, DomUtils } from "htmlparser2";
import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { createDb } from "../../src/worker/db/client.ts";
import { mail } from "../../src/worker/db/schema/index.ts";
import { receiveEmail } from "../../src/worker/inbound.ts";
import { MAIL_HTML_HEADERS, MAIL_HTML_HEADERS_WITH_IMAGES } from "../../src/worker/mail-html.ts";

async function setup() {
  const t = await createTestApp();
  const owner = await t.signUp("html-owner@example.test");
  const foreign = await t.signUp("html-foreign@example.test");
  const { mailboxes } = (await (
    await t.request("/api/mailboxes", { cookie: owner.cookie })
  ).json()) as { mailboxes: { id: string; address: string }[] };
  async function deliver(messageId: string, parts: string[]) {
    const data = new TextEncoder().encode(
      [
        "From: Billing <billing@example.test>",
        `To: ${mailboxes[0]!.address}`,
        `Message-ID: <${messageId}@example.test>`,
        "Subject: Statement",
        "MIME-Version: 1.0",
        ...parts,
        "",
      ].join("\r\n"),
    );
    await receiveEmail(
      {
        from: "billing@example.test",
        to: mailboxes[0]!.address,
        raw: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(data);
            controller.close();
          },
        }),
        rawSize: data.byteLength,
        headers: new Headers(),
        setReject(reason: string) {
          throw new Error(reason);
        },
        forward: async () => ({ messageId: "forward-test" }),
        reply: async () => ({ messageId: "reply-test" }),
      } satisfies ForwardableEmailMessage,
      t.env,
      { waitUntil() {} },
    );
    const [row] = await createDb(t.env.DB)
      .select()
      .from(mail)
      .where(eq(mail.messageId, `<${messageId}@example.test>`));
    return row!.id;
  }
  return { ...t, owner, foreign, mailboxes, deliver };
}

test("an HTML message is served as an inert, framed-only document with inline images", async () => {
  const t = await setup();
  try {
    const id = await t.deliver("html-statement", [
      'Content-Type: multipart/related; boundary="rel"',
      "",
      "--rel",
      "Content-Type: text/html; charset=utf-8",
      "",
      '<html><head><base href="https://evil.example/"><meta http-equiv="refresh" content="0;url=https://evil.example">',
      "<script>fetch('https://tracker.example/js')</script>",
      '<link rel="dns-prefetch" href="//dns.tracker.example"><link rel="preconnect" href="https://conn.tracker.example"></head>',
      '<body><img src="cid:logo@example.test" alt="Logo"><img src="https://tracker.example/pixel.gif">',
      '<p><a href="https://evil.example/login?a=1&amp;b=2" target="_top">https://bank.example/login</a>',
      '<a href="https://bank.example/help">Help</a> <a href="mailto:billing@example.test">Mail us</a></p>',
      '<iframe src="https://evil.example/frame"></iframe><object data="x.swf"></object>',
      "<table><tr><td>Total due</td><td>120 EUR</td></tr></table></body></html>",
      "--rel",
      "Content-Type: image/png",
      "Content-ID: <logo@example.test>",
      "Content-Disposition: inline",
      "Content-Transfer-Encoding: base64",
      "",
      "iVBORw0KGgo=",
      "--rel--",
    ]);
    const response = await t.request(`/api/mail/${id}/html`, { cookie: t.owner.cookie });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8");
    for (const [name, value] of Object.entries(MAIL_HTML_HEADERS))
      assert.equal(response.headers.get(name), value, name);
    assert.match(response.headers.get("content-security-policy")!, /default-src 'none'/);
    assert.match(
      response.headers.get("content-security-policy")!,
      /sandbox allow-same-origin allow-popups allow-popups-to-escape-sandbox$/,
    );
    const html = await response.text();
    assert.match(html, /^<!doctype html>/);
    assert.ok(html.includes('<meta name="senlo-body" content="html">'));
    assert.ok(html.includes('<meta name="senlo-remote" content="blocked">'));
    assert.ok(html.includes('src="data:image/png;base64,iVBORw0KGgo="'));
    assert.ok(html.includes("<td>120 EUR</td>"));
    assert.doesNotMatch(
      html,
      /<script|<base|<iframe|<object|<link|dns\.tracker|conn\.tracker|http-equiv="refresh"|cid:logo|_top/i,
    );
    const links = DomUtils.findAll((node) => node.name === "a", parseDocument(html).children);
    assert.equal(links.length, 3);
    const warning = new URL(links[0]!.attribs.href!, "https://app.example.test");
    assert.equal(warning.pathname, "/link");
    assert.equal(warning.search, "");
    const fragment = new URLSearchParams(warning.hash.slice(1));
    assert.equal(fragment.get("url"), "https://evil.example/login?a=1&b=2");
    assert.equal(fragment.get("shown"), "bank.example");
    assert.equal(links[1]!.attribs.href, "https://bank.example/help");
    assert.equal(links[2]!.attribs.href, "mailto:billing@example.test");
    for (const link of links) {
      assert.equal(link.attribs.target, "_blank");
      assert.equal(link.attribs.rel, "noopener noreferrer");
    }

    // Showing images for this one message allows HTTPS images and nothing else.
    const shown = await t.request(`/api/mail/${id}/html?images=show`, { cookie: t.owner.cookie });
    assert.equal(shown.status, 200);
    for (const [name, value] of Object.entries(MAIL_HTML_HEADERS_WITH_IMAGES))
      assert.equal(shown.headers.get(name), value, name);
    assert.equal(shown.headers.get("x-dns-prefetch-control"), "off");
    const policy = shown.headers.get("content-security-policy")!;
    assert.match(policy, /default-src 'none'/);
    assert.match(policy, /img-src data: https:;/);
    assert.doesNotMatch(policy, /script-src|connect-src|http:/);
    const shownHtml = await shown.text();
    assert.ok(shownHtml.includes('<meta name="senlo-remote" content="shown">'));
    assert.ok(shownHtml.includes('src="https://tracker.example/pixel.gif"'));
    assert.doesNotMatch(
      shownHtml,
      /<script|<base|<iframe|<object|<link|dns\.tracker|conn\.tracker/i,
    );
    assert.equal(
      (await t.request(`/api/mail/${id}/html?images=show`, { cookie: t.foreign.cookie })).status,
      404,
    );
    assert.equal(
      (await t.request(`/api/mail/${id}/html?images=all`, { cookie: t.owner.cookie })).status,
      422,
    );
  } finally {
    await t.dispose();
  }
});

test("images show by default only for authenticated, non-spam mail; tracking pixels never load", async () => {
  const t = await setup();
  try {
    const id = await t.deliver("html-safe-images", [
      "Content-Type: text/html; charset=utf-8",
      "",
      '<p>Your order shipped</p><img src="https://shop.example/hero.png" alt="Parcel">',
      '<img src="https://tracker.example/open.gif" width="1" height="1">',
      '<img src="https://tracker.example/hidden.gif" style="display: none">',
      '<img src="https://tracker.example/styled.gif" style="width:1px;height:1px!important">',
      '<img src="https://shop.example/thumb.png" width="1" height="80">',
    ]);
    const db = createDb(t.env.DB);
    const set = (patch: Partial<typeof mail.$inferInsert>) =>
      db.update(mail).set(patch).where(eq(mail.id, id));
    const open = async (query = "") => {
      const response = await t.request(`/api/mail/${id}/html${query}`, { cookie: t.owner.cookie });
      assert.equal(response.status, 200);
      return {
        policy: response.headers.get("content-security-policy")!,
        html: await response.text(),
      };
    };
    // Unauthenticated: blocked until the reader asks.
    let opened = await open();
    assert.equal(opened.policy, MAIL_HTML_HEADERS["Content-Security-Policy"]);
    assert.ok(opened.html.includes('<meta name="senlo-remote" content="blocked">'));
    // Pixels are dropped from the document in every mode; visible images stay.
    assert.doesNotMatch(opened.html, /tracker\.example/);
    assert.ok(opened.html.includes('src="https://shop.example/hero.png"'));
    assert.ok(opened.html.includes('src="https://shop.example/thumb.png"'));

    await set({ senderDmarc: "pass" });
    opened = await open();
    assert.equal(opened.policy, MAIL_HTML_HEADERS_WITH_IMAGES["Content-Security-Policy"]);
    assert.ok(opened.html.includes('<meta name="senlo-remote" content="shown">'));

    // Spam, by folder or by verdict, goes back to asking first.
    await set({ folder: "spam" });
    assert.ok((await open()).html.includes('content="blocked"'));
    await set({ folder: "inbox", spamVerdict: "spam" });
    assert.ok((await open()).html.includes('content="blocked"'));
    assert.ok((await open("?images=show")).html.includes('content="shown"'));
    // Imported copies carry no Cloudflare authentication, even if marked pass.
    await set({ spamVerdict: "not_spam", source: "proton_import" });
    assert.ok((await open()).html.includes('content="blocked"'));
    assert.equal(
      (await t.request(`/api/mail/${id}/html`, { cookie: t.foreign.cookie })).status,
      404,
    );
  } finally {
    await t.dispose();
  }
});

test("later opens serve the cached encrypted render; a new deployment or original renders again", async () => {
  const t = await setup();
  try {
    const id = await t.deliver("html-cached", [
      "Content-Type: text/html; charset=utf-8",
      "",
      '<p>Total due <b>120 EUR</b></p><img src="https://tracker.example/pixel.gif">',
    ]);
    const bucket = t.env.MAIL_FILES!;
    const reads: string[] = [];
    t.env.MAIL_FILES = new Proxy(bucket, {
      get(target, property) {
        if (property === "get")
          return (key: string, options?: R2GetOptions) => {
            reads.push(key.split("/")[0]!);
            return target.get(key, options);
          };
        const value: unknown = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const open = async (query = "") => {
      const response = await t.request(`/api/mail/${id}/html${query}`, { cookie: t.owner.cookie });
      assert.equal(response.status, 200);
      return response.text();
    };
    const first = await open();
    assert.deepEqual(reads.sort(), ["mail-html", "originals"]);
    assert.ok(first.includes("<b>120 EUR</b>"));
    // The render is stored encrypted and already waits for the delayed purge.
    const stored = await t.storedFiles.get(`mail-html/${id}`);
    assert.ok(stored);
    assert.ok(!new TextDecoder().decode(await stored.arrayBuffer()).includes("120 EUR"));
    const retired = await t.env.DB.prepare("SELECT 1 FROM object_purge WHERE object_key=?")
      .bind(`mail-html/${id}`)
      .first();
    assert.ok(retired);
    reads.length = 0;
    assert.equal(await open(), first);
    assert.ok((await open("?images=show")).includes('<meta name="senlo-remote" content="shown">'));
    assert.deepEqual(reads, ["mail-html", "mail-html"]);
    // Another workspace still gets nothing, without reading the cache.
    reads.length = 0;
    assert.equal(
      (await t.request(`/api/mail/${id}/html`, { cookie: t.foreign.cookie })).status,
      404,
    );
    assert.deepEqual(reads, []);
    // A render from another deployment is never reused.
    t.env.CF_VERSION_METADATA = { id: "next-version" };
    assert.equal(await open(), first);
    assert.deepEqual(reads.sort(), ["mail-html", "originals"]);
    // A moved render does not open under another message's key.
    const other = await t.deliver("html-other", [
      "Content-Type: text/html; charset=utf-8",
      "",
      "<p>Other message</p>",
    ]);
    const raw = (await t.storedFiles.get(`mail-html/${id}`))!;
    await t.storedFiles.put(`mail-html/${other}`, await raw.arrayBuffer(), {
      customMetadata: raw.customMetadata,
    });
    const moved = await t.request(`/api/mail/${other}/html`, { cookie: t.owner.cookie });
    assert.ok((await moved.text()).includes("Other message"));
  } finally {
    await t.dispose();
  }
});

test("a text-only message reports no HTML, and other workspaces and drafts get 404", async () => {
  const t = await setup();
  try {
    const id = await t.deliver("plain-statement", [
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Total due: 120 EUR",
    ]);
    const plain = await (
      await t.request(`/api/mail/${id}/html`, { cookie: t.owner.cookie })
    ).text();
    assert.ok(plain.includes('<meta name="senlo-body" content="text">'));
    assert.ok(!plain.includes("120 EUR"));
    assert.equal(
      (await t.request(`/api/mail/${id}/html`, { cookie: t.foreign.cookie })).status,
      404,
    );
    assert.equal((await t.request(`/api/mail/${id}/html`)).status, 401);
    const draft = (await (
      await t.request("/api/mail/drafts", {
        cookie: t.owner.cookie,
        method: "POST",
        body: JSON.stringify({
          requestId: crypto.randomUUID(),
          mailboxId: t.mailboxes[0]!.id,
          subject: "Draft",
          text: "Hi",
        }),
      })
    ).json()) as { message: { id: string } };
    assert.equal(
      (await t.request(`/api/mail/${draft.message.id}/html`, { cookie: t.owner.cookie })).status,
      404,
    );
  } finally {
    await t.dispose();
  }
});

test("oversized repeated inline images fall back to text without removing the original or files", async () => {
  const t = await setup();
  try {
    const id = await t.deliver("repeated-cid", [
      'Content-Type: multipart/related; boundary="repeat"',
      "",
      "--repeat",
      "Content-Type: text/html; charset=utf-8",
      "",
      '<img src="cid:repeat">'.repeat(8),
      "--repeat",
      "Content-Type: image/png",
      "Content-ID: <repeat>",
      "Content-Disposition: inline",
      "Content-Transfer-Encoding: base64",
      "",
      Buffer.alloc(2 * 1024 * 1024).toString("base64"),
      "--repeat--",
    ]);
    const response = await t.request(`/api/mail/${id}/html`, { cookie: t.owner.cookie });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /name="senlo-body" content="text"/);
    const files = (await (
      await t.request(`/api/mail/${id}/attachments`, { cookie: t.owner.cookie })
    ).json()) as { attachments: { size: number }[] };
    assert.equal(files.attachments.length, 1);
    assert.equal(files.attachments[0]!.size, 2 * 1024 * 1024);
    assert.equal(
      (await t.request(`/api/mail/${id}/original`, { cookie: t.owner.cookie })).status,
      200,
    );
  } finally {
    await t.dispose();
  }
});

test("an attached RFC822 message never becomes the outer reader HTML", async () => {
  const t = await setup();
  try {
    const id = await t.deliver("outer-message", [
      'Content-Type: multipart/mixed; boundary="outer"',
      "",
      "--outer",
      "Content-Type: text/plain",
      "",
      "Outer message only.",
      "--outer",
      "Content-Type: message/rfc822",
      'Content-Disposition: attachment; filename="attached.eml"',
      "",
      "From: attached@example.test",
      "Subject: Attached message",
      "Content-Type: text/html",
      "",
      "<p>Attached HTML must stay an attachment.</p>",
      "--outer--",
    ]);
    const response = await t.request(`/api/mail/${id}/html`, { cookie: t.owner.cookie });
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /name="senlo-body" content="text"/);
    assert.doesNotMatch(html, /Attached HTML/);
  } finally {
    await t.dispose();
  }
});
