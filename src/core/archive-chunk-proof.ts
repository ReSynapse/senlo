/** Standalone bounded chunk proofs. Incremental whole-file/MIME hashes and
 * synchronous metadata/path hashes deliberately keep their existing algorithm. */
import { archiveSha256, ARCHIVE_CHUNK_BYTES } from "./archive-hash.ts";
const PROBE = Uint8Array.of(97, 98, 99),
  PROBE_SHA256 = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
function hexadecimal(value: unknown) {
  try {
    if (!(value instanceof ArrayBuffer) || value.byteLength !== 32) return null;
    return Array.from(new Uint8Array(value), (byte) => byte.toString(16).padStart(2, "0")).join("");
  } catch {
    return null;
  }
}
export function createArchiveChunkProof(current: () => void) {
  let closed = false,
    pending: Promise<void> | null = null,
    capable: boolean | null = null,
    dispatch: ((bytes: Uint8Array<ArrayBuffer>) => Promise<ArrayBuffer>) | null = null;
  function check() {
    if (closed)
      throw Object.assign(new Error("Archive chunk proof is closed."), { name: "AbortError" });
    current();
  }
  check();
  try {
    const subtle = globalThis.crypto?.subtle,
      digest = subtle?.digest;
    if (subtle && typeof digest === "function")
      dispatch = (bytes) => digest.call(subtle, "SHA-256", bytes);
  } catch {
    // Optional runtime capability failure is not authority to change a proof.
  }
  check();
  if (!dispatch) capable = false;
  async function native(bytes: Uint8Array<ArrayBuffer>) {
    check();
    let result: unknown;
    try {
      // Keep the returned private snapshot separate even from an unusual
      // capability implementation that retains or mutates its input view.
      result = await dispatch!(new Uint8Array(bytes));
    } catch {
      check();
      return null;
    }
    check();
    const digest = hexadecimal(result);
    check();
    return digest;
  }
  async function calculate(bytes: Uint8Array<ArrayBuffer>) {
    if (capable === null) {
      const probe = await native(PROBE);
      check();
      capable = probe === PROBE_SHA256;
    }
    check();
    const nativeHash = capable ? await native(bytes) : null;
    check();
    if (nativeHash !== null) return { bytes, sha256: nativeHash };
    capable = false;
    const sha256 = archiveSha256(bytes);
    check();
    return { bytes, sha256 };
  }
  return {
    async prove(input: Uint8Array) {
      check();
      if (!(input instanceof Uint8Array) || input.byteLength > ARCHIVE_CHUNK_BYTES)
        throw new Error("Archive chunk proof exceeds its bounded input.");
      if (pending)
        throw new Error("Finish the current archive chunk proof before starting another.");
      const bytes = new Uint8Array(input);
      let finish!: () => void;
      const completion = new Promise<void>((resolve) => {
        finish = resolve;
      });
      pending = completion;
      try {
        const proof = await calculate(bytes);
        check();
        return proof;
      } finally {
        if (pending === completion) pending = null;
        finish();
      }
    },
    /** Synchronously refuse new work; await only completion, not the expected
     * cancellation/currentness rejection of an in-flight proof. */
    dispose() {
      closed = true;
      return pending ?? Promise.resolve();
    },
  };
}
