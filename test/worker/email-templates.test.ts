import assert from "node:assert/strict";
import test from "node:test";
import { systemFrom } from "../../src/worker/email/index.ts";
import { invitation } from "../../src/worker/email/templates.ts";

test("invitation mail escapes HTML and keeps user-chosen names to one bounded line", () => {
  const message = invitation(
    "Product",
    "to@example.com",
    "https://app.example/accept-invitation/i1",
    {
      organization: "Acme<script>alert(1)</script>",
      inviter: "Mallory\r\nBcc: victim@example.com",
      role: "member",
    },
  );
  assert.ok(!message.html.includes("<script>"));
  assert.ok(message.html.includes("Acme&lt;script&gt;"));
  assert.ok(
    !/[\r\n]/.test(message.subject),
    `subject has a line break: ${JSON.stringify(message.subject)}`,
  );
  assert.ok(message.subject.length <= 150);

  const long = invitation("Product", "to@example.com", "https://x", {
    organization: "o".repeat(500),
    inviter: "i".repeat(500),
    role: "member",
  });
  assert.ok(long.subject.length <= 150);
  assert.ok(!long.text.includes("o".repeat(81)));
});

test("system mail names the product beside a bare sender address", () => {
  const address = "noreply@example.test";
  assert.deepEqual(systemFrom({ PRODUCT_DISPLAY_NAME: "ReSynapse Mail" }, address), {
    name: "ReSynapse Mail",
    email: address,
  });
  assert.equal(systemFrom({ PRODUCT_DISPLAY_NAME: "" }, address), address);
  assert.equal(
    systemFrom({ PRODUCT_DISPLAY_NAME: "ReSynapse Mail" }, `Ops <${address}>`),
    `Ops <${address}>`,
  );
  // A name that would need quoting in a header is left out rather than escaped.
  assert.equal(systemFrom({ PRODUCT_DISPLAY_NAME: 'Acme, "Inc"' }, address), address);
});
