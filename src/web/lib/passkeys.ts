import { passkeyCancelled, type PasskeyPort } from "../../core/auth/passkey-port.ts";
import { ApiError } from "../../core/api/client.ts";

// The browser side of WebAuthn (ADR 0234). Values cross the API as base64url; the
// conversions are written out because `PublicKeyCredential.parseCreationOptionsFromJSON`
// and `toJSON()` are missing from browsers still in use.

function bytes(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}
function text(buffer: ArrayBuffer) {
  let binary = "";
  for (const byte of new Uint8Array(buffer)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
const TRANSPORTS = ["ble", "hybrid", "internal", "nfc", "usb"];
function descriptors(
  list: readonly { type: "public-key"; id: string; transports?: string[] }[],
): PublicKeyCredentialDescriptor[] {
  return list.map((item) => ({
    type: item.type,
    id: bytes(item.id),
    ...(item.transports
      ? {
          transports: item.transports.filter((value): value is AuthenticatorTransport =>
            TRANSPORTS.includes(value),
          ),
        }
      : {}),
  }));
}
/** A dismissed prompt, a timeout and "no key here" all look the same to a page. */
function refused(error: unknown): never {
  if (error instanceof DOMException) {
    if (error.name === "InvalidStateError")
      throw new ApiError(
        400,
        "passkey_exists",
        "This passkey or security key is already added to your account.",
      );
    if (error.name === "AbortError") throw error;
    throw passkeyCancelled();
  }
  throw error;
}

export const browserPasskeys: PasskeyPort = {
  available() {
    return (
      typeof window !== "undefined" &&
      window.isSecureContext &&
      typeof window.PublicKeyCredential === "function" &&
      typeof navigator.credentials?.create === "function"
    );
  },
  async create(options, signal) {
    let created: Credential | null;
    try {
      created = await navigator.credentials.create({
        signal,
        publicKey: {
          rp: options.rp,
          user: { ...options.user, id: bytes(options.user.id) },
          challenge: bytes(options.challenge),
          pubKeyCredParams: options.pubKeyCredParams,
          timeout: options.timeout,
          attestation: options.attestation,
          authenticatorSelection: options.authenticatorSelection,
          excludeCredentials: descriptors(options.excludeCredentials),
        },
      });
    } catch (error) {
      refused(error);
    }
    if (!(created instanceof PublicKeyCredential)) throw passkeyCancelled();
    const response = created.response as AuthenticatorAttestationResponse;
    const transports = response.getTransports?.().slice(0, 8);
    return {
      clientDataJSON: text(response.clientDataJSON),
      attestationObject: text(response.attestationObject),
      ...(transports?.length ? { transports } : {}),
    };
  },
  async get(options, signal) {
    let found: Credential | null;
    try {
      found = await navigator.credentials.get({
        signal,
        publicKey: {
          challenge: bytes(options.challenge),
          rpId: options.rpId,
          timeout: options.timeout,
          userVerification: options.userVerification,
          allowCredentials: descriptors(options.allowCredentials),
        },
      });
    } catch (error) {
      refused(error);
    }
    if (!(found instanceof PublicKeyCredential)) throw passkeyCancelled();
    const response = found.response as AuthenticatorAssertionResponse;
    return {
      id: text(found.rawId),
      clientDataJSON: text(response.clientDataJSON),
      authenticatorData: text(response.authenticatorData),
      signature: text(response.signature),
      ...(response.userHandle?.byteLength ? { userHandle: text(response.userHandle) } : {}),
    };
  },
};
