import { ApiError, type ApiClient } from "../api/client.ts";
import {
  finishPasskeySignIn,
  startPasskeySignIn,
  type PasskeyAssertion,
  type PasskeyAttestation,
  type PasskeyCreationOptions,
  type PasskeyRequestOptions,
} from "../contracts/account-security.ts";

/**
 * The platform's WebAuthn ceremony (ADR 0234). The web passes
 * `navigator.credentials`; a platform without passkeys passes nothing and the
 * models keep the authenticator-app and recovery-code paths.
 */
export interface PasskeyPort {
  /** Whether this device can create or use a passkey or security key. */
  available(): boolean;
  create(options: PasskeyCreationOptions, signal?: AbortSignal): Promise<PasskeyAttestation>;
  get(options: PasskeyRequestOptions, signal?: AbortSignal): Promise<PasskeyAssertion>;
}

/** The person dismissed the prompt, or the device has no matching key. */
export const passkeyCancelled = () =>
  new ApiError(
    400,
    "passkey_cancelled",
    "The passkey request was cancelled or timed out. Nothing changed.",
  );

/** Signed-out passkey sign-in: the server names no account and the browser
 * offers whichever passkeys it holds for this site. Resolves once the session
 * cookie is set. */
export async function passkeySignIn(api: ApiClient, port: PasskeyPort, signal?: AbortSignal) {
  const start = await api.call(startPasskeySignIn, { signal });
  const credential = await port.get(start.options, signal);
  await api.call(finishPasskeySignIn, {
    body: { challengeId: start.challengeId, credential },
    signal,
  });
}
