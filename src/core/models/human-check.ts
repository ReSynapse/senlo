import { computed, signal, type ReadonlySignal } from "@preact/signals-core";

/** Header Better Auth's captcha plugin reads (src/worker/human-check.ts). */
export const HUMAN_CHECK_HEADER = "x-captcha-response";

/**
 * Hands single-use Turnstile tokens from a platform widget to the next auth
 * request. A token proves nothing here; the server verifies it (ADR 0155).
 * Without a site key the request goes out unchanged and the server decides.
 */
export function createHumanCheck(siteKey: ReadonlySignal<string | null | undefined>) {
  const token = signal<string | null>(null),
    failure = signal<string | null>(null);
  const waiting = new Set<() => void>(),
    resets = new Set<() => void>();
  const wake = () => {
    for (const resolve of waiting) resolve();
  };
  return {
    siteKey: computed(() => siteKey.value || null),
    ready: computed(() => token.value !== null),
    failure,
    /** Widget callbacks. */
    issued(value: string) {
      failure.value = null;
      token.value = value;
      wake();
    },
    expired() {
      token.value = null;
    },
    failed(message: string) {
      token.value = null;
      failure.value = message;
      wake();
    },
    /** The widget registers how to mint a fresh token after one is spent. */
    onReset(reset: () => void) {
      resets.add(reset);
      return () => void resets.delete(reset);
    },
    /**
     * Headers for one request. Waits for the widget, then spends its token:
     * Turnstile tokens are single-use, so a retry needs a fresh one. A failed
     * widget or an abort sends no token; the server's refusal explains it.
     */
    async headers(abort?: AbortSignal): Promise<Record<string, string>> {
      if (!siteKey.peek()) return {};
      if (token.peek() === null && failure.peek() === null && !abort?.aborted)
        await new Promise<void>((resolve) => {
          const done = () => {
            waiting.delete(done);
            abort?.removeEventListener("abort", done);
            resolve();
          };
          waiting.add(done);
          abort?.addEventListener("abort", done, { once: true });
        });
      const value = token.peek();
      if (value === null || abort?.aborted) return {};
      token.value = null;
      for (const reset of resets) reset();
      return { [HUMAN_CHECK_HEADER]: value };
    },
  };
}
export type HumanCheck = ReturnType<typeof createHumanCheck>;

/** Merges a human-check token into auth request options. */
export async function withHumanCheck<
  T extends { signal?: AbortSignal; headers?: Record<string, string> },
>(check: HumanCheck | undefined, request: T): Promise<T> {
  if (!check) return request;
  const headers = await check.headers(request.signal);
  return Object.keys(headers).length
    ? { ...request, headers: { ...request.headers, ...headers } }
    : request;
}
