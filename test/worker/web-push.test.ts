import assert from "node:assert/strict";
import { test } from "node:test";
import {
  allowedPushEndpoint,
  base64UrlDecode,
  base64UrlEncode,
  buildPushRequest,
  encryptPushPayload,
  generateVapidKeys,
  MAX_PUSH_PLAINTEXT,
  vapidAuthorization,
} from "../../src/worker/web-push.ts";
import { testPushDevice, verifyVapid } from "../support/web-push.ts";

const text = (value: string) => new TextEncoder().encode(value);

test("payload encryption reproduces the RFC 8291 Appendix A vector", async () => {
  // https://www.rfc-editor.org/rfc/rfc8291#appendix-A
  const serverPublic = base64UrlDecode(
    "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  )!;
  const privateKey = await crypto.subtle.importKey(
    "jwk",
    {
      kty: "EC",
      crv: "P-256",
      d: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
      x: base64UrlEncode(serverPublic.subarray(1, 33)),
      y: base64UrlEncode(serverPublic.subarray(33)),
    },
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  );
  const publicKey = await crypto.subtle.importKey(
    "raw",
    serverPublic,
    { name: "ECDH", namedCurve: "P-256" },
    true,
    [],
  );
  const body = await encryptPushPayload({
    plaintext: text("When I grow up, I want to be a watermelon"),
    clientPublicKey: base64UrlDecode(
      "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
    )!,
    authSecret: base64UrlDecode("BTBZMqHH6r4Tts7J_aSIgg")!,
    salt: base64UrlDecode("DGv6ra1nlYgDCS1FRnbzlw")!,
    serverKeys: { privateKey, publicKey },
  });
  assert.equal(
    base64UrlEncode(body),
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
  );
});

test("each message uses a fresh salt and key, and only the subscriber can read it", async () => {
  const device = await testPushDevice(),
    other = await testPushDevice();
  const encrypt = () =>
    encryptPushPayload({
      plaintext: text("hello"),
      clientPublicKey: base64UrlDecode(device.input.p256dh)!,
      authSecret: base64UrlDecode(device.input.auth)!,
    });
  const [first, second] = [await encrypt(), await encrypt()];
  assert.notDeepEqual(first, second);
  assert.equal(await device.decrypt(first), "hello");
  assert.equal(await device.decrypt(second), "hello");
  await assert.rejects(other.decrypt(first));
  await assert.rejects(
    encryptPushPayload({
      plaintext: new Uint8Array(MAX_PUSH_PLAINTEXT + 1),
      clientPublicKey: base64UrlDecode(device.input.p256dh)!,
      authSecret: base64UrlDecode(device.input.auth)!,
    }),
    /push_payload_too_large/,
  );
  await assert.rejects(
    encryptPushPayload({
      plaintext: text("x"),
      clientPublicKey: new Uint8Array(65),
      authSecret: base64UrlDecode(device.input.auth)!,
    }),
    /push_subscription_keys_invalid/,
  );
});

test("the VAPID header is an ES256 token for one push service, valid for under a day", async () => {
  const keys = await generateVapidKeys(),
    now = Date.parse("2026-11-11T10:00:00Z");
  assert.equal(base64UrlDecode(keys.publicKey)?.length, 65);
  assert.equal(base64UrlDecode(keys.privateKey)?.length, 32);
  const verified = await verifyVapid(
    await vapidAuthorization({
      keys,
      audience: "https://fcm.googleapis.com",
      subject: "https://example.net",
      now,
    }),
  );
  assert.equal(verified.valid, true);
  assert.equal(verified.publicKey, keys.publicKey);
  assert.deepEqual(verified.header, { typ: "JWT", alg: "ES256" });
  assert.deepEqual(verified.claims, {
    aud: "https://fcm.googleapis.com",
    exp: now / 1000 + 12 * 60 * 60,
    sub: "https://example.net",
  });
  // A token signed by another key does not verify against this public key.
  const forged = await vapidAuthorization({
    keys: { publicKey: keys.publicKey, privateKey: (await generateVapidKeys()).privateKey },
    audience: "https://fcm.googleapis.com",
    subject: "https://example.net",
  }).then(verifyVapid, () => ({ valid: false }));
  assert.equal(forged.valid, false);
});

test("only https endpoints of the known push services are accepted", () => {
  for (const endpoint of [
    "https://fcm.googleapis.com/fcm/send/abc",
    "https://updates.push.services.mozilla.com/wpush/v2/abc",
    "https://web.push.apple.com/abc",
    "https://api.sandbox.push.apple.com/abc",
    "https://wns2-by3p.notify.windows.com/w/?token=abc",
  ])
    assert.ok(allowedPushEndpoint(endpoint), endpoint);
  for (const endpoint of [
    "http://fcm.googleapis.com/fcm/send/abc",
    "https://fcm.googleapis.com:8443/fcm/send/abc",
    "https://user:pass@fcm.googleapis.com/fcm/send/abc",
    "https://fcm.googleapis.com.attacker.example/fcm/send/abc",
    "https://attacker.example/?https://fcm.googleapis.com/",
    "https://push.apple.com/abc",
    "https://evilpush.apple.com/abc",
    "https://notify.windows.com/abc",
    "https://127.0.0.1/abc",
    "https://[::1]/abc",
    "https://localhost/abc",
    "https://app.test/api/dev/mailbox",
    "ftp://fcm.googleapis.com/abc",
    "not a url",
    "",
  ])
    assert.equal(allowedPushEndpoint(endpoint), null, endpoint);
});

test("a push request carries TTL, urgency, topic and the encrypted body, and refuses other hosts", async () => {
  const device = await testPushDevice("updates.push.services.mozilla.com"),
    vapid = await generateVapidKeys();
  const base = {
    payload: text('{"v":1}'),
    vapid,
    subject: "https://example.net",
    ttl: 60,
    urgency: "normal" as const,
    topic: "abc_DEF-123",
  };
  const request = await buildPushRequest({ ...base, subscription: device.input });
  assert.equal(request.endpoint, device.input.endpoint);
  assert.equal(request.headers.TTL, "60");
  assert.equal(request.headers.Urgency, "normal");
  assert.equal(request.headers.Topic, "abc_DEF-123");
  assert.equal(request.headers["Content-Encoding"], "aes128gcm");
  assert.equal(
    (await verifyVapid(request.headers.Authorization!)).claims.aud,
    "https://updates.push.services.mozilla.com",
  );
  assert.equal(await device.decrypt(request.body), '{"v":1}');
  await assert.rejects(
    buildPushRequest({
      ...base,
      subscription: { ...device.input, endpoint: "https://attacker.example/push" },
    }),
    /push_endpoint_refused/,
  );
  await assert.rejects(
    buildPushRequest({ ...base, subscription: device.input, topic: "has space" }),
    /push_topic_invalid/,
  );
});
