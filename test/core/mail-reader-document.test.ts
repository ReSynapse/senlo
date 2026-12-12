import assert from "node:assert/strict";
import test from "node:test";
import { LINK_CHECK_URL, readerDocument, readerLink } from "../../src/core/mail-reader-document.ts";

const page = (body: "html" | "text", remote: string, content = "") =>
  `<!doctype html><meta charset="utf-8"><meta name="senlo-body" content="${body}"><meta name="senlo-remote" content="${remote}">${content}`;

test("a text marker leaves the reader on the message text", () => {
  assert.deepEqual(readerDocument(page("text", "none"), { imagesShown: false, hideQuote: false }), {
    body: "text",
  });
  assert.deepEqual(readerDocument("<p>no marker</p>", { imagesShown: true, hideQuote: false }), {
    body: "text",
  });
});

test("the reader policy travels in the document and allows HTTPS images only once shown", () => {
  const blocked = readerDocument(page("html", "blocked", "<p>Hi</p>"), {
    imagesShown: false,
    hideQuote: false,
  });
  assert.equal(blocked.body, "html");
  if (blocked.body !== "html") return;
  assert.equal(blocked.remote, "blocked");
  assert.match(blocked.html, /^<!doctype html><meta http-equiv="Content-Security-Policy"/);
  assert.match(blocked.html, /default-src 'none'; style-src 'unsafe-inline'; img-src data:;/);
  assert.doesNotMatch(blocked.html, /https:;/);
  assert.doesNotMatch(blocked.html, /display:none/);
  // Asking to show images on a document the server still blocked keeps them blocked.
  const stillBlocked = readerDocument(page("html", "blocked"), {
    imagesShown: true,
    hideQuote: false,
  });
  assert.ok(stillBlocked.body === "html" && /img-src data:;/.test(stillBlocked.html));
  const shown = readerDocument(page("html", "shown"), { imagesShown: true, hideQuote: true });
  assert.ok(shown.body === "html");
  assert.equal(shown.remote, "shown");
  assert.match(shown.html, /img-src data: https:;/);
  assert.match(
    shown.html,
    /\.gmail_quote_container:last-child:not\(:first-child\)\{display:none!important\}/,
  );
});

test("deceptive link review stays inside the app and other links open outside", () => {
  const doc = readerDocument(
    page(
      "html",
      "none",
      '<a href="/link#url=https%3A%2F%2Fevil.example%2Fx&amp;shown=bank.example">bank.example</a>',
    ),
    { imagesShown: false, hideQuote: false },
  );
  assert.ok(doc.body === "html");
  assert.match(doc.html, new RegExp(` href="${LINK_CHECK_URL}#url=`));
  assert.deepEqual(
    readerLink(`${LINK_CHECK_URL}#url=https%3A%2F%2Fevil.example%2Fx&shown=bank.example`),
    {
      kind: "check",
      url: "https://evil.example/x",
      host: "evil.example",
      shown: "bank.example",
    },
  );
  assert.equal(readerLink(`${LINK_CHECK_URL}#url=javascript%3Aalert(1)&shown=a.example`), null);
  assert.deepEqual(readerLink("https://example.net/a"), {
    kind: "open",
    url: "https://example.net/a",
  });
  assert.deepEqual(readerLink("mailto:nina@example.test"), {
    kind: "open",
    url: "mailto:nina@example.test",
  });
  for (const refused of [
    "javascript:alert(1)",
    "senlo://reset",
    "file:///etc/hosts",
    "about:blank",
    "data:text/html,x",
  ])
    assert.equal(readerLink(refused), null, refused);
});
