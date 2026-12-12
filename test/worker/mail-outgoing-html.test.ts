import assert from "node:assert/strict";
import { test } from "node:test";
import { outgoingHtml } from "../../src/worker/mail-outgoing-html.ts";

test("plain text without links or bold sends no HTML part", () => {
  assert.equal(outgoingHtml("Hello <there> & welcome!\nSecond line.", null), undefined);
  assert.equal(
    outgoingHtml("See [the plan](javascript:alert(1)) and ** nothing **", null),
    undefined,
  );
});

test("Markdown links, bare URLs and bold become an escaped HTML part", () => {
  const html = outgoingHtml(
    "Hi <team> & co,\nSee [**the plan**](https://example.test/plan?a=1&b=2) or https://example.test/x.\n**Thanks**",
    null,
  );
  assert.equal(
    html,
    '<div style="white-space:pre-wrap"><div>Hi &lt;team&gt; &amp; co,<br>See ' +
      '<a href="https://example.test/plan?a=1&amp;b=2"><strong>the plan</strong></a> or ' +
      '<a href="https://example.test/x">https://example.test/x</a>.<br><strong>Thanks</strong></div></div>',
  );
  assert.match(
    outgoingHtml("Write to [us](mailto:team@example.test)", null)!,
    /<a href="mailto:team@example\.test">us<\/a>/,
  );
});

test("a label naming another site shows where the link really goes", () => {
  assert.equal(
    outgoingHtml("[paypal.com](https://evil.example.test/login)", null),
    '<div style="white-space:pre-wrap"><div>paypal.com (<a href="https://evil.example.test/login">' +
      "https://evil.example.test/login</a>)</div></div>",
  );
});

test("a quoted attribute cannot escape the link", () => {
  const html = outgoingHtml('[x](https://example.test/"onmouseover="alert(1))', null) ?? "";
  assert.doesNotMatch(html, /"onmouseover=/);
});

test("links in the body and signature also render beside a signature logo", () => {
  const html = outgoingHtml(
    "Agenda: [doc](https://example.test/doc)\n\n-- \nAlex\nhttps://example.org",
    "https://images.example.test/logo.png",
  )!;
  assert.match(
    html,
    /^<div style="white-space:pre-wrap"><div>Agenda: <a href="https:\/\/example\.test\/doc">doc<\/a><\/div><\/div>/,
  );
  assert.match(
    html,
    /<td valign="top" style="padding-bottom:4px">Alex<br><a href="https:\/\/example\.org\/">https:\/\/example\.org<\/a><\/td>/,
  );
  // Clients that end the message at the table (iPad Mail) still leave room under the tile.
  assert.match(html, /<td valign="top" style="padding:0 14px 4px 0">/);
});

test("italic, lists and quotes from the editor become HTML", () => {
  assert.equal(
    outgoingHtml("Hi _all_,\n- one\n- **two**\n3. three\n> quoted\n> - inside\nBye", null),
    '<div style="white-space:pre-wrap"><div>Hi <em>all</em>,</div>' +
      '<ul style="margin:0 0 0 1.5em;padding:0"><li>one</li><li><strong>two</strong></li></ul>' +
      '<ol style="margin:0 0 0 1.5em;padding:0" start="3"><li>three</li></ol>' +
      '<blockquote style="margin:0 0 0 0.8ex;border-left:1px solid #ccc;padding-left:1ex">' +
      '<div>quoted</div><ul style="margin:0 0 0 1.5em;padding:0"><li>inside</li></ul></blockquote>' +
      "<div>Bye</div></div>",
  );
  assert.equal(outgoingHtml("snake_case_name stays plain", null), undefined);
});
