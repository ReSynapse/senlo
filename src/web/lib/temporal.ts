import type { Temporal as Polyfill } from "@js-temporal/polyfill";

type TemporalApi = typeof Polyfill;

/**
 * The client build resolves `@js-temporal/polyfill` here (vite.config.ts), so
 * shared core code uses the browser's native Temporal and downloads the
 * polyfill only where it is missing (Safari). The binding is live: it is unset
 * until `loadTemporal()` resolves there, so code that calls Temporal must load
 * behind `withTemporal` or `loadTemporal`. Worker, mobile and tests import the
 * polyfill directly.
 */
export let Temporal = (globalThis as { Temporal?: TemporalApi }).Temporal as TemporalApi;

let loading: Promise<void> | null = null;

export function loadTemporal(): Promise<void> {
  if (Temporal) return Promise.resolve();
  loading ??= import("@js-temporal/polyfill").then(
    (polyfill) => {
      Temporal = polyfill.Temporal;
    },
    (error: unknown) => {
      loading = null;
      throw error;
    },
  );
  return loading;
}

/** Wraps a lazy loader so its module runs only once Temporal is available. */
export function withTemporal<T>(load: () => Promise<T>): () => Promise<T> {
  return () => Promise.all([load(), loadTemporal()]).then(([value]) => value);
}
