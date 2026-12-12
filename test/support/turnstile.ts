// Cloudflare siteverify stand-in for app tests (ADR 0155). No test reaches Cloudflare.
export const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
/** The token Cloudflare's test site keys issue. */
export const TURNSTILE_TOKEN = { "x-captcha-response": "XXXX.DUMMY.TOKEN.XXXX" };
/** Non-test keys, so hosted-mode fixtures enable the check. */
export const HOSTED_TURNSTILE = {
  TURNSTILE_SITE_KEY: "0x4AAAAAAAfixture-site",
  TURNSTILE_SECRET_KEY: "0x4AAAAAAAfixture-secret",
};

export type Verdict = { success: boolean; hostname?: string } | "down";

/** Replaces siteverify until the test ends; records what the Worker sent. */
export function stubSiteverify(
  context: { after(fn: () => void): void },
  verdict: () => Verdict = () => ({ success: true, hostname: "app.test" }),
) {
  const original = globalThis.fetch,
    calls: { secret: string; response: string }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== SITEVERIFY) return original(input, init);
    calls.push(JSON.parse(String(init?.body)));
    const outcome = verdict();
    if (outcome === "down") throw new TypeError("network down");
    return Response.json({ "error-codes": [], ...outcome });
  }) as typeof fetch;
  context.after(() => {
    globalThis.fetch = original;
  });
  return calls;
}
