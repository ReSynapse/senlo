import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import product from "../../product.json" with { type: "json" };

const configUrl = new URL("../../cloudflare.config.ts", import.meta.url).href;
const workerUrl = new URL("./worker-stub.ts", import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL === configUrl && specifier === "./src/worker/index.ts")
      return { url: workerUrl, shortCircuit: true, importAttributes: {} };
    return next(specifier, context);
  },
});
const { default: config } = await import("../../cloudflare.config.ts");
const bindings = ["MAIL_OBJECT_KEY", "MAIL_OBJECT_ENCRYPTION"];

test("development declares no mail object ring; production encrypts leniently (ADR 0151)", () => {
  assert.equal(Object.hasOwn(product.environments.development, "mailObjectEncryption"), false);
  const development = config({ mode: "development", isPreview: false }).worker.env;
  for (const binding of bindings) assert.equal(binding in development, false);

  assert.equal(Reflect.get(product.environments.production, "mailObjectEncryption"), "lenient");
  const production = config({ mode: "production", isPreview: false }).worker
    .env as unknown as Record<string, { type: string; value?: string }>;
  assert.equal(production.MAIL_OBJECT_KEY!.type, "secret");
  assert.equal(production.MAIL_OBJECT_ENCRYPTION!.value, "lenient");
});

test("an unknown mode is refused instead of deploying a misconfigured Worker", () => {
  const declared = Reflect.get(product.environments.production, "mailObjectEncryption");
  Reflect.set(product.environments.production, "mailObjectEncryption", "on");
  try {
    assert.throws(() => config({ mode: "production", isPreview: false }), /mailObjectEncryption/);
  } finally {
    Reflect.set(product.environments.production, "mailObjectEncryption", declared);
  }
});
