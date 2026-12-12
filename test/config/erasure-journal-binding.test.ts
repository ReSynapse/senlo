import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import product from "../../product.json" with { type: "json" };

// Load the real typed configuration with an inert Worker entrypoint.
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

test("every environment declares its own erasure journal bucket beside the files bucket (ADR 0157)", () => {
  const names = new Set<string>();
  for (const mode of ["development", "production"]) {
    const env = config({ mode, isPreview: false }).worker.env as unknown as Record<
      string,
      { type: string; name: string }
    >;
    assert.equal(env.ERASURE_JOURNAL!.type, "r2");
    assert.equal(env.ERASURE_JOURNAL!.name, `${product.name}-erasure-journal-${mode}`);
    assert.equal(env.MAIL_FILES!.name, `${product.name}-attachments-${mode}`);
    names.add(env.ERASURE_JOURNAL!.name);
  }
  assert.equal(names.size, 2);
});
