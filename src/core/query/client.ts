import { QueryClient, type QueryKey } from "@tanstack/query-core";

export { QueryClient, type QueryKey };

/** Cached reads count as fresh this long; after that they show at once and revalidate. */
export const FRESH_MS = 30_000;

export interface QueryClientOptions {
  /** Unused entries stay this long. Infinity sets no timers (Node tests, model-owned caches). */
  gcTime?: number;
}

/**
 * One cache per signed-in account. Models own fencing and error state, so the
 * client never retries (writes must never replay) and never waits for the
 * browser's online flag: a failed request surfaces as `network_error` at once.
 */
export function createQueryClient(options: QueryClientOptions = {}): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: FRESH_MS,
        gcTime: options.gcTime ?? 5 * 60_000,
        retry: false,
        networkMode: "always",
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
      },
      mutations: { retry: false, networkMode: "always" },
    },
  });
}
