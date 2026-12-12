import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { convertToWranglerConfig, resolveAndParseConfig } from "@cloudflare/config";
import { test } from "node:test";
import product from "../../product.json" with { type: "json" };

// Load the real typed configuration and real cf/config binding constructors.
// Only the special Worker entrypoint import is replaced with an inert module;
// this check must not load/build/start the application Worker or its services.
const configUrl = new URL("../../cloudflare.config.ts", import.meta.url).href;
const workerUrl = new URL("./worker-stub.ts", import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL === configUrl && specifier === "./src/worker/index.ts")
      return { url: workerUrl, shortCircuit: true, importAttributes: {} };
    return nextResolve(specifier, context);
  },
});
const { default: config } = await import("../../cloudflare.config.ts");
const resolved = (mode?: string) => config({ mode, isPreview: false });
const namespaces = (mode?: string) => {
  const env = resolved(mode).worker.env;
  assert.equal(env.AUTH_RATE_LIMITER.type, "rate-limit");
  assert.equal(env.TELEMETRY_RATE_LIMITER.type, "rate-limit");
  return [env.AUTH_RATE_LIMITER.namespace, env.TELEMETRY_RATE_LIMITER.namespace];
};

test("development and default mode retain their existing local namespaces", () => {
  assert.deepEqual(namespaces("development"), ["1001", "1002"]);
  assert.deepEqual(namespaces(), ["1001", "1002"]);
});
test("production candidates remain distinct from known active namespaces", () => {
  assert.deepEqual(namespaces("production"), ["2026102703", "2026102704"]);
  const used = new Set(["1001", "1002", "1003", "1004", "1005", "1006"]);
  for (const id of namespaces("production")) assert.equal(used.has(id), false);
});
test("namespace isolation preserves existing limiter thresholds and Worker names", () => {
  for (const mode of ["development", "production"]) {
    const { worker } = resolved(mode);
    assert.equal(worker.name, `${product.name}-${mode}`);
    assert.deepEqual(worker.env.AUTH_RATE_LIMITER.simple, {
      limit: 20,
      period: 60,
    });
    assert.deepEqual(worker.env.TELEMETRY_RATE_LIMITER.simple, {
      limit: 30,
      period: 60,
    });
  }
});
test("unknown modes fail rather than falling back to another environment", () => {
  assert.throws(() => resolved("unexpected"), /Unknown environment: unexpected/);
});

test("factory preview omits every container and refuses production instead of weakening hosted protections", async () => {
  const previous = process.env.SENLO_FACTORY_PREVIEW;
  process.env.SENLO_FACTORY_PREVIEW = "1";
  try {
    const input = resolved("development");
    assert.deepEqual(input.containers, []);
    assert.deepEqual(input.worker.exports.MetadataEgress, {
      type: "durable-object",
      storage: "sqlite",
    });
    assert.equal(input.worker.env.FACTORY_PREVIEW.value, "1");
    assert.equal(input.worker.env.APP_ENV.value, "development");
    assert.equal(input.worker.env.DB.id, "00000000-0000-4000-8000-000000000000");
    assert.equal(input.worker.env.EMAIL_PROVIDER.value, "dev-mailbox");
    assert.equal(input.worker.env.TURNSTILE_SITE_KEY.value, "");
    const parsed = await resolveAndParseConfig(
      {
        ...input,
        worker: { ...input.worker, entrypoint: "./src/worker/index.ts" },
      },
      { mode: "development", isPreview: false },
    );
    assert.ok(parsed.success);
    const translated = convertToWranglerConfig(parsed.data);
    assert.deepEqual(translated.containers ?? [], []);
    assert.equal(translated.exports?.MetadataEgress?.container, undefined);
    assert.throws(() => resolved("production"), /only available in development/);
  } finally {
    if (previous === undefined) delete process.env.SENLO_FACTORY_PREVIEW;
    else process.env.SENLO_FACTORY_PREVIEW = previous;
  }
  assert.equal(resolved("production").containers.length, 1);
  assert.equal(resolved("production").worker.env.FACTORY_PREVIEW.value, "");
});

test("production email reaches any recipient", () => {
  assert.equal(product.environments.production.email.recipients, "any");
  assert.deepEqual(resolved("production").worker.env.EMAIL, {
    type: "send-email",
  });
});
test("hosted sending refuses an unstated recipient scope and lists several allowed addresses", async () => {
  const email: { recipients?: unknown } = product.environments.production.email;
  const original = email.recipients;
  try {
    for (const recipients of [undefined, [], "anyone", ""]) {
      email.recipients = recipients;
      assert.throws(() => resolved("production"), /Set email\.recipients for production/);
    }
    email.recipients = ["a@example.test"];
    assert.deepEqual(resolved("production").worker.env.EMAIL, {
      type: "send-email",
      destinationAddress: "a@example.test",
    });
    email.recipients = ["a@example.test", "b@example.test"];
    const input = resolved("production");
    assert.deepEqual(input.worker.env.EMAIL, {
      type: "send-email",
      allowedDestinationAddresses: ["a@example.test", "b@example.test"],
    });
    const parsed = await resolveAndParseConfig(
      {
        ...input,
        worker: { ...input.worker, entrypoint: "./src/worker/index.ts" },
      },
      { mode: "production", isPreview: false },
    );
    assert.ok(parsed.success);
    assert.deepEqual(convertToWranglerConfig(parsed.data).send_email, [
      {
        name: "EMAIL",
        allowed_destination_addresses: ["a@example.test", "b@example.test"],
      },
    ]);
    email.recipients = "any";
    assert.deepEqual(resolved("production").worker.env.EMAIL, {
      type: "send-email",
    });
  } finally {
    email.recipients = original;
  }
});

// One fixed native-DO identity supplies the instance cap; this policy rejects
// provider max_instances. Keep the approved image and SSH-off settings exact.
test("metadata container keeps one named image with Durable Object scheduling and SSH disabled", () => {
  for (const mode of ["development", "production"]) {
    const config = resolved(mode);
    assert.ok(config.worker.compatibilityFlags.includes("enable_request_signal"));
    assert.equal(config.containers.length, 1);
    const container = config.containers[0];
    assert.deepEqual(container, {
      name: `${product.name}-metadata-${mode}`,
      schedulingPolicy: "durable-object",
      images: {
        base: { dockerfile: "./src/egress/Dockerfile", buildContext: "." },
      },
      ssh: { enabled: false },
    });
    const metadata = config.worker.exports.MetadataEgress;
    assert.ok("container" in metadata);
    assert.equal(metadata.container, container);
  }
});

// The pinned durableObject constructor emits script_name even for this Worker's
// own name. Local exported classes use the runtime's implicit loopback binding.
test("metadata export stays local and production serves only the configured hosts", async () => {
  for (const mode of ["development", "production"]) {
    const input = resolved(mode);
    // Vite lowers the special cf-worker import to a path before schema parsing.
    // Keep that one boundary inert here; validate the actual remaining config.
    const parsed = await resolveAndParseConfig(
      {
        ...input,
        worker: { ...input.worker, entrypoint: "./src/worker/index.ts" },
      },
      { mode, isPreview: false },
    );
    assert.ok(parsed.success);
    const worker = parsed.data.worker;
    assert.ok(worker);
    assert.ok(worker.compatibilityFlags?.includes("enable_ctx_exports"));
    assert.equal(Object.hasOwn(worker.env ?? {}, "CIMD_EGRESS"), false);
    const translated = convertToWranglerConfig(parsed.data);
    assert.deepEqual(translated.durable_objects?.bindings ?? [], []);
    assert.deepEqual(translated.exports?.MetadataEgress, {
      type: "durable-object",
      storage: "sqlite",
      container: `${product.name}-metadata-${mode}`,
    });
    if (mode === "production") {
      const { url, redirectHosts, auth } = product.environments.production;
      assert.deepEqual(
        translated.routes,
        [new URL(url).hostname, ...redirectHosts].map((pattern) => ({
          pattern,
          custom_domain: true,
        })),
      );
      assert.deepEqual(worker.env?.APP_URL, { type: "text", value: url });
      assert.deepEqual(
        worker.env?.REDIRECT_HOSTS,
        redirectHosts.length ? { type: "text", value: redirectHosts.join(",") } : undefined,
      );
      assert.deepEqual(
        worker.env?.PASSKEY_RP_ID,
        auth.passkeyRpId ? { type: "text", value: auth.passkeyRpId } : undefined,
      );
      assert.equal(translated.workers_dev, false);
      assert.equal(translated.preview_urls, false);
    } else {
      assert.equal(Object.hasOwn(worker, "workersDev"), false);
      assert.equal(Object.hasOwn(worker, "previewUrls"), false);
      assert.equal(Object.hasOwn(worker, "domains"), false);
      assert.equal(Object.hasOwn(worker.env ?? {}, "REDIRECT_HOSTS"), false);
      assert.equal(Object.hasOwn(worker.env ?? {}, "PASSKEY_RP_ID"), false);
    }
  }
});

// ADR 0155: Turnstile guards signup, verification resend and reset requests.
test("development uses Cloudflare's always-pass test key; production has its own widget", () => {
  const development = resolved("development").worker.env;
  assert.deepEqual(development.TURNSTILE_SITE_KEY, {
    type: "text",
    value: "1x00000000000000000000AA",
  });
  assert.deepEqual(development.TURNSTILE_SECRET_KEY, { type: "secret" });
  const production = resolved("production").worker.env;
  if (Reflect.get(product, "selfHost") !== true)
    assert.ok(product.environments.production.auth.turnstile.siteKey);
  assert.deepEqual(production.TURNSTILE_SITE_KEY, {
    type: "text",
    value: product.environments.production.auth.turnstile.siteKey,
  });
  assert.deepEqual(
    production.TURNSTILE_SECRET_KEY,
    product.environments.production.auth.turnstile.siteKey ? { type: "secret" } : undefined,
  );
});
test("hosted Turnstile refuses test keys, declares its secret and gates public signup", () => {
  const auth: {
    turnstile?: { siteKey: string };
    publicSignupEnabled?: boolean;
    operatorMailbox?: string;
  } = product.environments.production.auth;
  const original = {
    ...auth,
    turnstile: auth.turnstile && { ...auth.turnstile },
  };
  try {
    for (const siteKey of [
      "1x00000000000000000000AA",
      "2x00000000000000000000AB",
      "3x00000000000000000000FF",
    ]) {
      auth.turnstile = { siteKey };
      assert.throws(() => resolved("production"), /real Turnstile site key for production/);
    }
    auth.turnstile = { siteKey: "0x4AAAAAAAexample" };
    const env = resolved("production").worker.env;
    assert.deepEqual(env.TURNSTILE_SITE_KEY, {
      type: "text",
      value: "0x4AAAAAAAexample",
    });
    assert.deepEqual(env.TURNSTILE_SECRET_KEY, { type: "secret" });
    auth.publicSignupEnabled = true;
    auth.operatorMailbox = "reports@ops.example.test";
    assert.equal(resolved("production").worker.env.PUBLIC_SIGNUP_ENABLED.value, "true");
    auth.turnstile = { siteKey: "" };
    assert.throws(
      () => resolved("production"),
      /Public signup on production requires auth\.turnstile/,
    );
  } finally {
    Object.assign(auth, original);
  }
});
