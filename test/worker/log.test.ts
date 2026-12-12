import assert from "node:assert/strict";
import test from "node:test";
import {
  errorSummary,
  messageShape,
  serializeError,
  createLogger,
  redact,
  redactText,
} from "../../src/worker/observability/log.ts";

test("redacts sensitive keys at any depth", () => {
  assert.deepEqual(
    redact({
      userId: "u1",
      headers: { authorization: "Bearer x", cookie: "a=b", "x-request-id": "r" },
      body: { password: "p", email: "e@x.io", nested: { apiKey: "k" } },
    }),
    {
      userId: "u1",
      headers: { authorization: "[redacted]", cookie: "[redacted]", "x-request-id": "r" },
      body: { password: "[redacted]", email: "[redacted]", nested: { apiKey: "[redacted]" } },
    },
  );
});

test("redacts credentials inside free text", () => {
  const text = redactText(
    "GET /cb?code=abc&state=xyz Bearer tok.en.value eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl ann@example.com secret: hunter2",
  );
  for (const leaked of ["abc", "xyz", "tok.en.value", "eyJhbGciOi", "ann@example.com", "hunter2"]) {
    assert.ok(!text.includes(leaked), `${leaked} survived: ${text}`);
  }
});

test("redacts query parameters, JSON-shaped secrets and token paths in text", () => {
  const text = redactText(
    [
      "Failed query: insert into note values (?, ?, ?)",
      "params: n1,u1,my private diary entry",
      'body {"password":"hunter2","token": "t0k3n"}',
      "GET /api/auth/reset-password/abcdef123 failed",
      "GET /api/agent-files?link=eyJ1c2VySWQ.AgentLinkSig failed",
    ].join("\n"),
  );
  for (const leaked of [
    "my private diary entry",
    "hunter2",
    "t0k3n",
    "abcdef123",
    "AgentLinkSig",
  ]) {
    assert.ok(!text.includes(leaked), `${leaked} survived: ${text}`);
  }
  assert.ok(text.includes("Failed query: insert into note"), "the query shape stays for debugging");
});

test("bounds size and depth", () => {
  assert.ok(redactText("x".repeat(5_000)).length <= 1_001);
  assert.equal(
    JSON.stringify(redact({ a: { b: { c: { d: { e: 1 } } } } })),
    '{"a":{"b":{"c":{"d":"[truncated]"}}}}',
  );
});

test("children add fields and levels below the minimum are dropped", () => {
  const records: unknown[] = [];
  const log = createLogger(
    { service: "api" },
    { minLevel: "info", sink: (_, r) => records.push(r) },
  );
  log.child({ requestId: "r1" }).debug("ignored");
  log.child({ requestId: "r1" }).info("kept", { count: 2 });
  assert.deepEqual(records, [
    { level: "info", event: "kept", service: "api", requestId: "r1", count: 2 },
  ]);
});

test("multiline SQL parameters cannot leak email bodies, even text shaped like stack frames", () => {
  const body =
    "First private line\nSecond private line\n    at PrivateCustomer (/private/mail:1:1)";
  const error = new Error(`Failed query: insert into mail values (?)\nparams: ${body}`);
  const safe = JSON.stringify(serializeError(error));
  assert.ok(safe.includes("Failed query: insert into mail"));
  assert.ok(!safe.includes("First private line"));
  assert.ok(!safe.includes("Second private line"));
  assert.ok(!safe.includes("PrivateCustomer"));
});

test("errorSummary keeps only the error class and status, never provider body text", () => {
  class ResourceNotFound extends Error {
    constructor(readonly statusCode: number) {
      super('{"detail":"Customer private@example.test not found","body":"raw provider payload"}');
      this.name = "ResourceNotFound";
    }
  }
  const polar = new ResourceNotFound(404);
  assert.deepEqual(errorSummary(polar), { errorName: "ResourceNotFound", statusCode: 404 });
  const wrapped = new Error("Failed query: select ... params: secret body", { cause: polar });
  assert.deepEqual(errorSummary(wrapped), { errorName: "Error", causeName: "ResourceNotFound" });
  const odd = Object.assign(new Error("x"), {
    name: "Bad name with spaces <script>",
    status: 9999,
  });
  assert.deepEqual(errorSummary(odd), { errorName: "Error" });
  assert.deepEqual(errorSummary("private text"), { errorName: "NonError" });
  const records: unknown[] = [];
  createLogger({}, { sink: (_, record) => records.push(record) }).warn("billing.reconcile_failed", {
    organizationId: "org",
    ...errorSummary(polar),
  });
  assert.equal(JSON.stringify(records).includes("provider"), false);
});

test("redacts names, subjects, files, domains, URLs and client fingerprints by key", () => {
  const record = redact({
    event: "kept",
    name: "Ada Lovelace",
    displayName: "Ada",
    organizationName: "Ada's shop",
    subject: "Private plans",
    filename: "contract.pdf",
    domain: "ada.example",
    customDomain: "ada.example",
    url: "https://ada.example/x",
    returnUrl: "https://ada.example/y",
    userAgent: "Mozilla/5.0",
    remoteIp: "203.0.113.5",
    from: "a",
    to: "b",
    // Structural fields with similar names stay readable.
    errorName: "TypeError",
    causeName: "ResourceNotFound",
    domainId: "dom_1",
    route: "/api/domains/:id",
    template: "verify-email",
  }) as Record<string, unknown>;
  for (const key of [
    "name",
    "displayName",
    "organizationName",
    "subject",
    "filename",
    "domain",
    "customDomain",
    "url",
    "returnUrl",
    "userAgent",
    "remoteIp",
    "from",
    "to",
  ])
    assert.equal(record[key], "[redacted]", key);
  assert.equal(record.errorName, "TypeError");
  assert.equal(record.causeName, "ResourceNotFound");
  assert.equal(record.domainId, "dom_1");
  assert.equal(record.route, "/api/domains/:id");
  assert.equal(record.template, "verify-email");
  // Errors keep their class name: `name` comes from serializeError, not a field.
  assert.equal(
    (redact({ error: new TypeError("x") }) as { error: { name: string } }).error.name,
    "TypeError",
  );
});

test("redacts IP addresses and ID-carrying paths in text, but not times or stack positions", () => {
  const text = redactText(
    "from 203.0.113.5 and 2001:db8::1 and 2001:0db8:85a3:0000:0000:8a2e:0370:7334 GET /accept-invitation/inv5813 at 2026-10-31T12:34:56.000Z (https://app.test/a.js:12:34) /accept-invitation/:id",
  );
  for (const leaked of ["203.0.113.5", "2001:db8::1", "8a2e:0370:7334", "inv5813"])
    assert.ok(!text.includes(leaked), `${leaked} survived: ${text}`);
  for (const kept of ["12:34:56.000Z", "a.js:12:34", "/accept-invitation/:id"])
    assert.ok(text.includes(kept), `${kept} was redacted: ${text}`);
});

test("messageShape keeps a dependency message's wording without its URLs or domains", () => {
  assert.equal(
    messageShape("Invalid callbackURL: https://evil.example/after?x=1"),
    "Invalid callbackURL: [url]",
  );
  assert.equal(
    messageShape("DNS resolution failure while validating domain ownership for acme.example.co.uk"),
    "DNS resolution failure while validating domain ownership for [domain]",
  );
});
