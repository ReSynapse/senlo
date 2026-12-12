import { ApiError } from "../api/client.ts";
import {
  sessionUserSchema,
  type SessionUser,
  type SignInInput,
  type SignUpInput,
} from "../contracts/session.ts";

export interface AuthRequestOptions {
  signal?: AbortSignal;
  /** A one-action proof is forwarded only with the reviewed auth request. */
  headers?: Record<string, string>;
  /** Explicit account refresh after verification: bypass the signed cookie cache. */
  fresh?: boolean;
}
type ClientRequestOptions = { fetchOptions?: AuthRequestOptions };

/** What the models need from authentication, independent of platform. */
export interface AuthPort {
  getSession(options?: AuthRequestOptions): Promise<SessionUser | null>;
  signIn(input: SignInInput, options?: AuthRequestOptions): Promise<SessionUser>;
  /** Null grants no session; show verification/invitation guidance. */
  signUp(input: SignUpInput, options?: AuthRequestOptions): Promise<SessionUser | null>;
  signOut(options?: AuthRequestOptions): Promise<void>;
  /** Always resolves for unknown addresses too, so it cannot probe accounts. */
  requestPasswordReset(
    email: string,
    redirectTo: string,
    options?: AuthRequestOptions,
  ): Promise<void>;
  resetPassword(token: string, newPassword: string, options?: AuthRequestOptions): Promise<void>;
  sendVerificationEmail(
    email: string,
    callbackURL: string,
    options?: AuthRequestOptions,
  ): Promise<void>;
}

type BetterAuthResult<T> = Promise<{
  data: T | null;
  error: { status: number; message?: string; code?: string } | null;
}>;

/**
 * The slice of a Better Auth client this port uses. The web app passes the
 * vanilla client from `better-auth/client`; an Expo app passes one created
 * with the `@better-auth/expo` client plugin. Both share this adapter.
 */
export interface BetterAuthClientLike {
  getSession(
    input?: ClientRequestOptions & { query?: { disableCookieCache?: boolean } },
  ): BetterAuthResult<{ user: unknown } | null>;
  signIn: { email(input: SignInInput & ClientRequestOptions): BetterAuthResult<unknown> };
  signUp: {
    email(
      input: SignUpInput & { callbackURL?: string } & ClientRequestOptions,
    ): BetterAuthResult<unknown>;
  };
  signOut(input?: ClientRequestOptions): BetterAuthResult<unknown>;
  requestPasswordReset(
    input: { email: string; redirectTo: string } & ClientRequestOptions,
  ): BetterAuthResult<unknown>;
  resetPassword(
    input: { token: string; newPassword: string } & ClientRequestOptions,
  ): BetterAuthResult<unknown>;
  sendVerificationEmail(
    input: { email: string; callbackURL: string } & ClientRequestOptions,
  ): BetterAuthResult<unknown>;
}

async function unwrap<T>(result: BetterAuthResult<T>): Promise<T | null> {
  let outcome: Awaited<BetterAuthResult<T>>;
  try {
    outcome = await result;
  } catch (caught) {
    if (caught instanceof ApiError) throw caught;
    if (caught instanceof Error && caught.name === "AbortError") throw caught;
    throw new ApiError(0, "network_error", "Could not reach the server.");
  }
  if (outcome.error) {
    const { status, code, message } = outcome.error;
    throw new ApiError(
      status,
      code?.toLowerCase() ?? "auth_error",
      message ?? "Authentication failed.",
    );
  }
  return outcome.data;
}

export interface BetterAuthPortOptions {
  /** Where the email-verification link lands after sign-up (web path or deep link). */
  verifiedCallbackURL?: string;
}

export function betterAuthPort(
  client: BetterAuthClientLike,
  options: BetterAuthPortOptions = {},
): AuthPort {
  async function getSession(request?: AuthRequestOptions) {
    const data = await unwrap(
      client.getSession({
        fetchOptions: { signal: request?.signal },
        ...(request?.fresh ? { query: { disableCookieCache: true } } : {}),
      }),
    );
    // Parsing keeps only the fields the product contract names.
    return data?.user ? sessionUserSchema.parse(data.user) : null;
  }
  async function requireSession(request?: AuthRequestOptions) {
    if (request?.signal?.aborted) throw Object.assign(new Error("Aborted"), { name: "AbortError" });
    const user = await getSession(request);
    if (!user) throw new ApiError(401, "unauthorized", "Sign in did not create a session.");
    return user;
  }
  return {
    getSession,
    async signIn(input, request) {
      await unwrap(client.signIn.email({ ...input, fetchOptions: request }));
      return requireSession(request);
    },
    async signUp(input, request) {
      await unwrap(
        client.signUp.email({
          ...input,
          callbackURL: options.verifiedCallbackURL,
          fetchOptions: request,
        }),
      );
      if (request?.signal?.aborted)
        throw Object.assign(new Error("Aborted"), { name: "AbortError" });
      return getSession(request);
    },
    async signOut(request) {
      await unwrap(client.signOut({ fetchOptions: request }));
    },
    async requestPasswordReset(email, redirectTo, request) {
      await unwrap(client.requestPasswordReset({ email, redirectTo, fetchOptions: request }));
    },
    async resetPassword(token, newPassword, request) {
      await unwrap(client.resetPassword({ token, newPassword, fetchOptions: request }));
    },
    async sendVerificationEmail(email, callbackURL, request) {
      await unwrap(
        client.sendVerificationEmail({
          email,
          callbackURL,
          ...(request ? { fetchOptions: request } : {}),
        }),
      );
    },
  };
}
