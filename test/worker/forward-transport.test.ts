import assert from "node:assert/strict";
import { test } from "node:test";
import { createTestApp } from "../support/app.ts";
import { devMailbox } from "../../src/worker/email/senders.ts";
import {
  createForwardTransport,
  forwardLoopMarker,
  forwardWireBytes,
  ForwardRefusal,
  MAX_FORWARD_BYTES,
  verifiedForwardLoop,
} from "../../src/worker/forward-transport.ts";
import { contentDigest } from "../../src/worker/mail-transfer.ts";

const id = "11111111-1111-4111-8111-111111111111",
  organizationId = "org-forward-transport",
  delivery = { id, organizationId },
  secret = { BETTER_AUTH_SECRET: "test-secret-that-is-long-enough-0123456789" };
const source = new TextEncoder().encode(
  "From: Original <original@example.test>\r\nTo: source@example.test\r\nSubject: Original\r\nContent-Type: application/octet-stream\r\n\r\n",
);
async function message(raw?: Uint8Array) {
  return {
    deliveryId: id,
    from: "owned@example.org",
    to: "destination@external.test",
    raw: raw ?? (await forwardWireBytes(secret, source, delivery)),
  };
}
async function streamBytes(stream: ReadableStream<Uint8Array>) {
  const chunks = [];
  const reader = stream.getReader();
  let size = 0;
  for (;;) {
    const read = await reader.read();
    if (read.done) break;
    chunks.push(read.value);
    size += read.value.length;
  }
  const output = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.length;
  }
  return output;
}
test("raw transport preserves every original binary MIME byte while using an independently owned envelope", async () => {
  const t = await createTestApp({ EMAIL_PROVIDER: "cloudflare", APP_ENV: "staging" });
  try {
    const raw = new Uint8Array(source.length + 6);
    raw.set(source);
    raw.set([0, 255, 254, 128, 13, 10], source.length);
    const wire = await forwardWireBytes(t.env, raw, delivery);
    let received: ReadableStream<Uint8Array> | null = null;
    let calls = 0;
    t.env.EMAIL = {
      send: async (envelope) => {
        calls++;
        assert.equal(envelope.from, "owned@example.org");
        assert.equal(envelope.to, "destination@external.test");
        assert.ok(received);
        assert.deepEqual(await streamBytes(received), wire);
        return { messageId: "accepted-raw" };
      },
    };
    const transport = createForwardTransport(t.env, {
      messageFactory: (from, to, stream) => {
        received = stream;
        return { from, to };
      },
    });
    await transport.prepare();
    const receipt = await transport.send(await message(wire));
    assert.equal(receipt.messageId, "accepted-raw");
    assert.equal(calls, 1);
    const prefix = new TextEncoder().encode(
      `X-Senlo-Forwarded: ${await forwardLoopMarker(t.env, delivery)}\r\nX-Auto-Response-Suppress: All\r\n`,
    );
    assert.match(new TextDecoder().decode(prefix), new RegExp(`^X-Senlo-Forwarded: ${id}; v1=`));
    assert.deepEqual(wire.slice(0, prefix.length), prefix);
    assert.deepEqual(wire.slice(prefix.length), raw);
  } finally {
    await t.dispose();
  }
});
test("only documented rejection codes prove safe non-acceptance; ambiguous provider exceptions remain unclassified", async () => {
  const t = await createTestApp({ EMAIL_PROVIDER: "cloudflare", APP_ENV: "staging" });
  try {
    for (const [code, reason, retryable] of [
      ["E_RATE_LIMIT_EXCEEDED", "provider_rate_limit", true],
      ["E_DAILY_LIMIT_EXCEEDED", "provider_daily_limit", true],
      ["E_SENDER_NOT_VERIFIED", "provider_sender_unverified", false],
      ["E_RECIPIENT_NOT_ALLOWED", "provider_recipient_blocked", false],
      ["E_RECIPIENT_SUPPRESSED", "provider_suppressed", false],
      ["E_CONTENT_TOO_LARGE", "content_too_large", false],
      ["E_VALIDATION_ERROR", "provider_invalid", false],
    ] as const) {
      t.env.EMAIL = {
        send: async () => {
          throw Object.assign(new Error("private provider payload"), { code });
        },
      };
      const transport = createForwardTransport(t.env, {
        messageFactory: (from, to) => ({ from, to }),
      });
      await transport.prepare();
      await assert.rejects(
        transport.send(await message()),
        (error) =>
          error instanceof ForwardRefusal &&
          error.reason === reason &&
          error.retryable === retryable,
      );
    }
    for (const code of ["E_INTERNAL_SERVER_ERROR", "E_DELIVERY_FAILED", "unknown"]) {
      const failure = Object.assign(new Error("ambiguous receipt"), { code });
      t.env.EMAIL = {
        send: async () => {
          throw failure;
        },
      };
      const transport = createForwardTransport(t.env, {
        messageFactory: (from, to) => ({ from, to }),
      });
      await transport.prepare();
      await assert.rejects(transport.send(await message()), (error) => error === failure);
    }
  } finally {
    await t.dispose();
  }
});
test("development forwarding captures digest/size receipts locally and unsupported hosted providers fail before sending", async () => {
  const t = await createTestApp();
  try {
    const transport = createForwardTransport(t.env);
    await transport.prepare();
    const wire = await message();
    const receipt = await transport.send(wire);
    assert.equal(receipt.messageId, `dev-forward-${id}`);
    const captured = (await devMailbox(t.env, t.env.DB).list())[0]!;
    assert.equal(captured.template, "auto-forward");
    assert.match(captured.text, new RegExp(await contentDigest(wire.raw)));
    assert.match(captured.text, new RegExp(`Size: ${wire.raw.length} bytes`));
    assert.equal(captured.text.includes("Original <"), false);
    for (const provider of ["resend", "", "dev-mailbox"]) {
      const unsupported = createForwardTransport({
        ...t.env,
        APP_ENV: "staging",
        EMAIL_PROVIDER: provider,
      });
      await assert.rejects(
        unsupported.prepare(),
        (error) => error instanceof ForwardRefusal && error.reason === "transport_unconfigured",
      );
    }
    await assert.rejects(
      forwardWireBytes(t.env, new Uint8Array(MAX_FORWARD_BYTES), delivery),
      (error) => error instanceof ForwardRefusal && error.reason === "content_too_large",
    );
    await assert.rejects(
      forwardWireBytes(t.env, source, { id: "bad\r\nInjected: true", organizationId }),
      ForwardRefusal,
    );
    await assert.rejects(
      forwardWireBytes({ BETTER_AUTH_SECRET: "short" }, source, delivery),
      (error) => error instanceof ForwardRefusal && error.reason === "transport_unconfigured",
    );
  } finally {
    await t.dispose();
  }
});
test("only a loop marker this installation signed for the same workspace verifies", async () => {
  const marker = await forwardLoopMarker(secret, delivery);
  assert.equal(await verifiedForwardLoop(secret, organizationId, [marker]), true);
  assert.equal(await verifiedForwardLoop(secret, organizationId, [` ${marker} `]), true);
  // A sender-written header, a bare delivery ID, a tampered ID or signature,
  // another workspace and another installation's secret are all content.
  const [, signature] = marker.split("; v1=");
  for (const forged of [
    id,
    "earlier-delivery",
    `${id}; v1=${"A".repeat(43)}`,
    `22222222-2222-4222-8222-222222222222; v1=${signature}`,
    `${marker}x`,
  ])
    assert.equal(await verifiedForwardLoop(secret, organizationId, [forged]), false, forged);
  assert.equal(await verifiedForwardLoop(secret, "another-org", [marker]), false);
  assert.equal(
    await verifiedForwardLoop(
      { BETTER_AUTH_SECRET: "another-installation-secret-0123456789" },
      organizationId,
      [marker],
    ),
    false,
  );
  assert.equal(
    await verifiedForwardLoop({ BETTER_AUTH_SECRET: "" }, organizationId, [marker]),
    false,
  );
  // Forged headers before a genuine one do not hide it, within a small bound.
  assert.equal(
    await verifiedForwardLoop(secret, organizationId, [...Array(7).fill(id), marker]),
    true,
  );
  assert.equal(
    await verifiedForwardLoop(secret, organizationId, [...Array(8).fill(id), marker]),
    false,
  );
});
