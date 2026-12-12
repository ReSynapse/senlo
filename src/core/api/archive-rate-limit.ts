import { ApiError, type ApiClient, type CallArgs } from "./client.ts";
import type { Endpoint, EndpointResponse } from "./endpoint.ts";

export const ARCHIVE_RATE_LIMIT_WAIT_MS = 61000;
export const ARCHIVE_RATE_LIMIT_RETRIES = 3;
export type ArchiveWait = (milliseconds: number, signal?: AbortSignal) => Promise<void>;

function cancelled() {
  return Object.assign(new Error("Archive transfer cancelled."), { name: "AbortError" });
}
function check(signal?: AbortSignal) {
  if (signal?.aborted) throw cancelled();
}
/** Shared browser/native timer; cancellation releases its timer and listener. */
export const waitForArchiveRateLimit: ArchiveWait = (milliseconds, signal) => {
  check(signal);
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, milliseconds);
    function abort() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      reject(cancelled());
    }
    signal?.addEventListener("abort", abort, { once: true });
    // Handle a signal replaced/aborted while the timer was being installed.
    if (signal?.aborted) abort();
  });
};

/** Retry only an explicit server refusal before a transfer mutation ran.
 * Transport errors and ambiguous server errors retain their existing recovery
 * behavior. Request args and idempotency identities remain identical on 429.
 */
export function createArchiveApi(
  api: ApiClient,
  options: {
    signal?: AbortSignal;
    progress?: (message: string) => void;
    wait?: ArchiveWait;
  } = {},
): ApiClient {
  const wait = options.wait ?? waitForArchiveRateLimit;
  return {
    async call<E extends Endpoint>(
      endpoint: E,
      ...args: CallArgs<E>
    ): Promise<EndpointResponse<E>> {
      const signal = args[0]?.signal ?? options.signal;
      let retries = 0;
      for (;;) {
        check(signal);
        try {
          const result = await api.call(endpoint, ...args);
          check(signal);
          return result;
        } catch (error) {
          check(signal);
          if (
            !(error instanceof ApiError) ||
            error.status !== 429 ||
            retries >= ARCHIVE_RATE_LIMIT_RETRIES
          )
            throw error;
          retries++;
          options.progress?.(
            `Rate limit reached. Waiting 61 seconds before retrying (${retries} of ${ARCHIVE_RATE_LIMIT_RETRIES}).`,
          );
          await wait(ARCHIVE_RATE_LIMIT_WAIT_MS, signal);
          check(signal);
        }
      }
    },
  };
}
