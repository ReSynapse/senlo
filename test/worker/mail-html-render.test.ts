import assert from "node:assert/strict";
import { test } from "node:test";
import { parseDocument, DomUtils } from "htmlparser2";
import { renderMailHtml, MAIL_HTML_LIMITS } from "../../src/worker/mail-html-render.ts";
import {
  MAIL_HTML_DOCUMENT_CODE_UNITS,
  MAIL_LINK_CODE_UNITS,
  mailWebUrl,
} from "../../src/core/mail-html-policy.ts";

const base = "https://mail.example.test/api/mail/owned/html";
const render = (html: string) => renderMailHtml(html, [], base, 512);
const anchors = (body: string) =>
  DomUtils.findAll(
    (node) => ["a", "area"].includes(node.name.split(":").at(-1)!),
    parseDocument(body).children,
  );

test("repeated CID references refuse before constructing an oversized document", () => {
  const image = {
    contentId: "one",
    mimeType: "image/png",
    content: new Uint8Array(2 * 1024 * 1024),
  };
  assert.equal(renderMailHtml('<img src="cid:one">'.repeat(8), [image], base, 512), null);
});

test("tokenized anchors canonicalize all web forms and cannot retain opener attributes", () => {
  const cases = [
    '<a href="//evil.example/login" rel="opener" target="_top">https://bank.example/login</a>',
    '<a href="https&colon;//evil.example/login" target="_blank" rel="opener">https://bank.example/login</a>',
    '<a href="ht&#x09;tps://evil.example/login" target="_blank" rel="opener">https://bank.example/login</a>',
    '<a href="https://evil.example/a>b" title="quoted > value" rel="opener">https://bank.example/login</a>',
    '<a href="//evil.example/login" rel="opener">https://bank.example/login',
    '<svg><a xlink:href="//evil.example/login" target="_blank" rel="opener"><text>https://bank.example/login</text></a></svg>',
    '<map><area href="//evil.example/login" alt="https://bank.example/login" target="_blank" rel="opener"></map>',
    '<svg:a href="//evil.example/login" foo:target="_top" foo:rel="opener">https://bank.example/login</svg:a>',
  ];
  for (const input of cases) {
    const result = render(input);
    assert.ok(result, input);
    const links = anchors(result.body);
    assert.equal(links.length, 1, input);
    const a = links[0]!.attribs;
    assert.equal(a.target, "_blank");
    assert.equal(a.rel, "noopener noreferrer");
    assert.equal(a["xlink:href"], undefined);
    assert.equal(a["foo:target"], undefined);
    assert.equal(a["foo:rel"], undefined);
    // The destination rides in the fragment, which browsers never send to a server.
    assert.ok(a.href!.startsWith("/link#"), input);
    const warning = new URL(a.href!, base);
    assert.equal(warning.search, "", input);
    const fragment = new URLSearchParams(warning.hash.slice(1));
    assert.equal(new URL(fragment.get("url")!).hostname, "evil.example");
    assert.equal(fragment.get("shown"), "bank.example");
  }
});

test("relative links are canonical, unsafe/missing/oversized destinations are inert", () => {
  const result = render(
    '<a href="../help">Help</a><a href="/help">Help</a><a href="javascript:alert(1)" target="_blank" rel="opener">Bad</a><a rel="opener">No URL</a><a href="mailto:owner@example.test">Mail</a><a href="tel:+321234567">Phone</a>',
  );
  assert.ok(result);
  const links = anchors(result.body);
  assert.equal(links[0]!.attribs.href, "https://mail.example.test/api/mail/help");
  assert.equal(links[1]!.attribs.href, "https://mail.example.test/help");
  assert.equal(links[2]!.attribs.href, undefined);
  assert.equal(links[3]!.attribs.href, undefined);
  assert.equal(links[4]!.attribs.href, "mailto:owner@example.test");
  assert.equal(links[5]!.attribs.href, "tel:+321234567");
  for (const link of links) {
    assert.equal(link.attribs.target, "_blank");
    assert.equal(link.attribs.rel, "noopener noreferrer");
  }
  const big = render(
    `<a href="https://evil.example/${"x".repeat(MAIL_LINK_CODE_UNITS)}" rel="opener">Long</a>`,
  );
  assert.ok(big);
  assert.equal(anchors(big.body)[0]!.attribs.href, undefined);
  assert.equal(mailWebUrl("javascript:alert(1)"), null);
  assert.equal(mailWebUrl("https://a.example/" + "x".repeat(MAIL_LINK_CODE_UNITS)), null);
});

test("decoded text cannot introduce markup and normalized meta/base are dropped", () => {
  const result = render(
    '<meta http-equiv="re&#102;resh" content="0;url=https://evil.example"><base href="https://evil.example/"><p>&lt;a href="//evil.example" target="_blank" rel="opener"&gt;Text&lt;/a&gt;</p><script>alert(1)</script><iframe src="https://evil.example"></iframe>',
  );
  assert.ok(result);
  assert.equal(anchors(result.body).length, 0);
  assert.doesNotMatch(result.body, /<meta|<base|<script|<iframe/);
  assert.match(result.body, /&lt;a href=/);
  const encodedStyle = render(
    '<svg><style>&lt;/style&gt;&lt;a href="//evil.example"&gt;</style></svg>',
  );
  assert.ok(encodedStyle);
  assert.equal(anchors(encodedStyle.body).length, 0);
  assert.equal(render('<svg><style><a href="//evil.example">Bad</a></style></svg>'), null);
});

test("CID exact boundary and every escaped attribute/text chunk share one output budget", () => {
  const image = {
    contentId: "one",
    mimeType: "image/png",
    content: new Uint8Array(2 * 1024 * 1024),
  };
  const small = renderMailHtml('<img src="cid:one"><img src="cid:one">', [image], base, 512);
  assert.ok(small);
  assert.equal((small.body.match(/data:image\/png;base64,/g) ?? []).length, 2);
  assert.ok(small.body.length + 512 <= MAIL_HTML_DOCUMENT_CODE_UNITS);
  const html =
    '<a href="//evil.example/a?x=%25" title="' +
    "&quot;".repeat(100) +
    '">https://bank.example/login</a>';
  const many = render(html.repeat(Math.floor(MAIL_HTML_LIMITS.htmlCodeUnits / html.length)));
  assert.ok(many === null || many.body.length + 512 <= MAIL_HTML_DOCUMENT_CODE_UNITS);
  assert.equal(renderMailHtml("x".repeat(MAIL_HTML_LIMITS.htmlCodeUnits + 1), [], base, 512), null);
  assert.equal(render("<div>".repeat(257) + "x"), null);
});

test("many empty anchor tokens fall back before parser work or chunk state grows", () => {
  assert.equal(render("<a></a>".repeat(100000)), null);
});

test("opening-token attribute overhead is bounded even for hundreds of thousands of empty areas", () => {
  assert.equal(render("<area>".repeat(Math.floor(MAIL_HTML_LIMITS.htmlCodeUnits / 6))), null);
  const image = {
    contentId: "one",
    mimeType: "image/png",
    content: new Uint8Array(2 * 1024 * 1024),
  };
  const html = '<img src="cid:one">'.repeat(4) + "<p title='" + '"'.repeat(1024 * 1024) + "'>x</p>";
  assert.equal(renderMailHtml(html, [image], base, 512), null);
});

test("SVG declarative mutation cannot change rewritten navigation after parsing", () => {
  for (const tag of [
    "set",
    "animate",
    "animateColor",
    "animateMotion",
    "animateTransform",
    "discard",
    "mpath",
    "svg:set",
  ]) {
    const result = render(
      `<svg><a href="https://bank.example/login">https://bank.example/login<${tag} attributeName="href" to="//evil.example/login" values="https://bank.example/login;//evil.example/login" begin="0s" dur="1ms" fill="freeze" /></a></svg>`,
    );
    assert.ok(result);
    const [link] = anchors(result.body);
    assert.equal(link!.attribs.href, "https://bank.example/login");
    assert.equal(link!.attribs.target, "_blank");
    assert.equal(link!.attribs.rel, "noopener noreferrer");
    assert.doesNotMatch(
      result.body,
      /evil\.example|attributeName|attributename|<(?:svg:)?(?:set|animate|discard|mpath)\b/i,
    );
  }
});

test("sender link hints and CSS imports cannot reach the sender", () => {
  for (const rel of ["dns-prefetch", "preconnect", "prefetch", "preload", "stylesheet", "icon"]) {
    for (const markup of [
      `<link rel="${rel}" href="//u123.tracker.example/x"><p>Hi</p>`,
      `<svg><link rel="${rel}" href="https://u123.tracker.example/x" /></svg><p>Hi</p>`,
      `<LINK REL="${rel}" HREF="https://u123.tracker.example/x"></link><p>Hi</p>`,
    ]) {
      const result = render(markup);
      assert.ok(result, markup);
      assert.doesNotMatch(result.body, /<link|tracker\.example/i, markup);
      assert.match(result.body, /<p>Hi<\/p>/);
    }
  }
  const imported = render(
    '<style>@import url("https://u123.tracker.example/a.css"); @IMPORT "//u123.tracker.example/b.css"; p{color:red}</style><p>Hi</p>',
  );
  assert.ok(imported);
  assert.doesNotMatch(imported.body, /@import/i);
  assert.match(imported.body, /p\{color:red\}/);
  // A CSS-escaped at-keyword is only ever hostile; it falls back to text.
  assert.equal(
    render('<style>@\\69mport url("https://u123.tracker.example/c.css");</style>'),
    null,
  );
});

test("raw-text elements and angle brackets in attributes cannot smuggle live links", () => {
  for (const tag of ["noembed", "noframes", "noscript"]) {
    const input = `<${tag}><span title="</${tag}><a href='https://evil.example/'>x</a>">y</span></${tag}><p>after</p>`;
    const result = render(input);
    assert.ok(result, input);
    assert.doesNotMatch(result.body, new RegExp(`<${tag}|evil\\.example`, "i"), input);
    assert.match(result.body, /<p>after<\/p>/);
  }
  // The tokenizer already reads xmp as raw text, like a browser, so the anchor
  // after it is a real one and goes through link rewriting.
  const xmp = render(
    `<xmp><span title="</xmp><a href='//evil.example/'>https://bank.example</a>">y</xmp>`,
  );
  assert.ok(xmp);
  assert.doesNotMatch(xmp.body, /<xmp/);
  assert.ok(anchors(xmp.body).every((a) => a.attribs.href!.startsWith("/link#")));
  const plaintext = render("<p>before</p><plaintext><a href='https://evil.example/'>x</a>");
  assert.ok(plaintext);
  assert.doesNotMatch(plaintext.body, /plaintext|evil\.example/i);
  assert.doesNotMatch(
    render('<link rel="stylesheet" href="https://evil.example/x.css">')!.body,
    /link|evil/,
  );
  const attribute = render(
    `<span title="</noembed><a href='https://evil.example/'>x</a>">y</span>`,
  );
  assert.ok(attribute);
  assert.equal(
    attribute.body,
    `<span title="&lt;/noembed&gt;&lt;a href='https://evil.example/'&gt;x&lt;/a&gt;">y</span>`,
  );
});
