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
const modes = ["development", "production"] as const;

test("production enables scoped domain setup with purchases off and separate auth keys", () => {
  for (const mode of modes) {
    const env = config({ mode, isPreview: false }).worker.env;
    const settings = product.environments[mode];
    assert.equal(env.MAIL_DOMAIN.value, product.mailDomain);
    assert.equal(env.WORKSPACE_OWNER_EMAIL.value, product.workspaceOwnerEmail);
    assert.equal(env.EMAIL_FROM.value, settings.email.from);
    assert.equal(env.CF_ACCOUNT_ID.value, settings.domainServices.accountId);
    if (mode === "production" && Reflect.get(product, "selfHost") !== true)
      assert.ok(settings.domainServices.accountId);
    if (settings.domainServices.accountId)
      assert.deepEqual(env.CF_REGISTRAR_TOKEN, { type: "secret" });
    else assert.equal("CF_REGISTRAR_TOKEN" in env, false);
    assert.equal(env.DOMAIN_PURCHASE_ENABLED.value, "false");
    assert.equal(env.POLAR_DOMAIN_PRODUCT_ID.value, "");
    // Production keeps its platform domain and operator mailbox (ADR 0159) but serves
    // one owner: public signup is closed and needs no friends code (ADR 0254).
    assert.equal(env.PUBLIC_SIGNUP_ENABLED.value, "false");
    assert.equal(env.PUBLIC_MAIL_DOMAIN.value, settings.auth.publicMailDomain);
    assert.equal(env.OPERATOR_MAILBOX.value, settings.auth.operatorMailbox);
    if (mode === "production") assert.equal("SIGNUP_INVITE_CODE" in env, false);
    // Accounts accept the version the policy pages show (ADR 0153).
    assert.equal(env.TERMS_VERSION.value, product.environments[mode].legal.effectiveDate);
    for (const binding of [
      "POLAR_DOMAIN_WEBHOOK_SECRET",
      "POLAR_ACCESS_TOKEN",
      "POLAR_WEBHOOK_SECRET",
    ])
      assert.equal(binding in env, false);
    assert.deepEqual(env.BETTER_AUTH_SECRET, { type: "secret" });
    assert.deepEqual(env.AUTH_SECURITY_GENERATION, { type: "secret" });
    assert.deepEqual(env.ACCOUNT_FACTOR_KEY, { type: "secret" });
  }
});
