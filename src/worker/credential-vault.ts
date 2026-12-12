import { createEnvelope, KeyRingError } from "./key-ring.ts";
import { assertLiveService } from "./recovery-mode.ts";
import type { AppBindings } from "./env.ts";

type Mode = Pick<AppBindings, "SERVICE_MODE">;
export interface CredentialContext<Kind extends string> {
  organizationId: string;
  connectionId: string;
  generation: number;
  kind: Kind;
}
export interface CredentialVault<Kind extends string> {
  seal(token: string, context: CredentialContext<Kind>): Promise<string>;
  open(ciphertext: string, context: CredentialContext<Kind>): Promise<string>;
}

const TOKEN_BYTES = 8192;
export function validCredentialToken(value: string) {
  return (
    value.length > 0 &&
    value.length <= TOKEN_BYTES &&
    [...value].every((character) => character.charCodeAt(0) >= 33 && character.charCodeAt(0) <= 126)
  );
}

/** Independently provisioned key ring, never the auth secret or backup key.
 * Ciphertexts are bound to tenant, connection, token kind and rotation generation.
 * The ring remains an external recovery dependency, outside the service archive.
 */
export function createCredentialVault<Kind extends string>(
  env: Mode,
  ring: string,
  options: { label: string; kinds: readonly Kind[]; error: () => Error },
): CredentialVault<Kind> {
  assertLiveService(env);
  const guard = () => assertLiveService(env);
  let envelope: ReturnType<typeof createEnvelope>;
  try {
    envelope = createEnvelope(ring, options.label, { plaintextBytes: TOKEN_BYTES }, guard);
  } catch {
    throw options.error();
  }
  const context = (value: CredentialContext<Kind>) => {
    if (
      !value.organizationId ||
      value.organizationId.length > 64 ||
      !value.connectionId ||
      value.connectionId.length > 64 ||
      !Number.isSafeInteger(value.generation) ||
      value.generation < 0 ||
      !options.kinds.includes(value.kind)
    )
      throw options.error();
    return [value.organizationId, value.connectionId, value.generation, value.kind];
  };
  return {
    async seal(token, value) {
      guard();
      if (!validCredentialToken(token)) throw options.error();
      try {
        return await envelope.seal(new TextEncoder().encode(token), context(value));
      } catch (error) {
        guard();
        throw error instanceof KeyRingError ? options.error() : error;
      }
    },
    async open(ciphertext, value) {
      guard();
      try {
        const token = new TextDecoder("utf-8", { fatal: true }).decode(
          await envelope.open(ciphertext, context(value)),
        );
        if (!validCredentialToken(token)) throw options.error();
        return token;
      } catch {
        guard();
        throw options.error();
      }
    },
  };
}
