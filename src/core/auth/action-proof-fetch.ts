import { ApiError } from "../api/client.ts";
import type { HttpMethod } from "../api/endpoint.ts";

export interface ProtectedAction {
  method: HttpMethod;
  path: string;
  bodySha256: string;
}

/** Hex SHA-256 with WebCrypto, which browsers, Workers and Node provide. */
async function webSha256(bytes: Uint8Array<ArrayBuffer>) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The callback may ask for a code. A proof is private to this exact dispatch. */
export function createActionProofFetch(options: {
  origin: string;
  fetch?: typeof fetch;
  context(): unknown;
  authorize(action: ProtectedAction, signal?: AbortSignal): Promise<string>;
  restricted?(): void;
  /** Hex SHA-256 of a body. Defaults to WebCrypto; runtimes without it pass `archiveSha256`. */
  sha256?(bytes: Uint8Array<ArrayBuffer>): string | Promise<string>;
}): typeof fetch {
  const send = options.fetch ?? ((input, init) => fetch(input, init)),
    sha256 = options.sha256 ?? webSha256;
  return async (input, init) => {
    const context = options.context(),
      target = typeof input === "string" || input instanceof URL ? String(input) : null,
      body = init?.body,
      method = (init?.method ?? "GET").toUpperCase(),
      dispatch = {
        ...init,
        headers: new Headers(
          init?.headers ??
            (typeof input === "object" && "headers" in input ? input.headers : undefined),
        ),
      },
      signal =
        init?.signal ?? (typeof input === "object" && "signal" in input ? input.signal : null),
      check = () => {
        if (signal?.aborted || context !== options.context())
          throw Object.assign(new Error("Action cancelled."), { name: "AbortError" });
      };
    check();
    const response = await send(target ?? input, dispatch);
    check();
    if (response.status !== 403) return response;
    const failure: unknown = await response
      .clone()
      .json()
      .catch(() => null);
    check();
    const error =
      failure && typeof failure === "object" && "error" in failure ? failure.error : failure;
    if (!error || typeof error !== "object" || !("code" in error)) return response;
    // A terms change mid-session re-reads status, which shows the acceptance gate.
    if (error.code === "account_protection_required" || error.code === "terms_required") {
      options.restricted?.();
      return response;
    }
    if (error.code !== "action_proof_required") return response;

    // The real clients dispatch immutable JSON strings. Stream/FormData bodies
    // cannot be reconstructed safely after a refusal, and never gain a retry.
    if (target === null)
      throw new ApiError(403, "action_proof_required", "Review this action again before retrying.");
    const url = new URL(target, options.origin);
    if (
      url.origin !== new URL(options.origin).origin ||
      url.pathname === "/api/account-security/step-up" ||
      !["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method) ||
      (body !== undefined && body !== null && typeof body !== "string")
    )
      return response;
    const action: ProtectedAction = {
      method: method as HttpMethod,
      path: url.pathname + url.search,
      bodySha256: await sha256(new TextEncoder().encode(body ?? "")),
    };
    check();
    const proof = await options.authorize(action, signal ?? undefined);
    check();
    if (!proof) throw new ApiError(403, "action_proof_required", "Confirm this action again.");
    const headers = new Headers(dispatch.headers);
    headers.set("X-Senlo-Action-Proof", proof);
    // Only this explicit pre-effect refusal is retried, once. Network failures,
    // unknown outcomes and a second refusal return to ordinary recovery.
    const result = await send(target, { ...dispatch, headers });
    check();
    return result;
  };
}
