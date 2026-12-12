/** Explicit verification only. These operations have no import, publication,
 * local-draft retirement or identity-allocation capability. */
import { z } from "zod";
import { ApiError, type ApiClient } from "./api/client.ts";
import * as c from "./contracts/import-mapping-verification.ts";

export interface ImportMappingVerificationInput {
  reviewId: string;
  sourceJournalId: string;
  rootSha256: string;
}
export interface ImportMappingVerificationOptions {
  signal?: AbortSignal;
  /** A captured user/workspace generation predicate. A replaced generation must
   * stay false; a false observation is also latched for this invocation. */
  isCurrent?(): boolean;
  onProgress?(receipt: Readonly<c.ImportMappingVerificationReceipt>): void | Promise<void>;
}
export class ImportMappingVerificationError extends ApiError {
  constructor(readonly reason: "invalid" | "identity" | "regression" | "stalled") {
    super(
      409,
      "mapping_verification_" + reason,
      reason === "stalled"
        ? "Verification did not advance. Read this same review before explicitly trying again."
        : reason === "identity"
          ? "The verification receipt does not match this saved review."
          : reason === "regression"
            ? "Verification progress changed unexpectedly. Read this same review before continuing."
            : "The verification receipt is inconsistent. Read this same review before continuing.",
    );
    this.name = "ImportMappingVerificationError";
  }
}
const inputSchema = z
  .object({
    reviewId: z.uuid(),
    sourceJournalId: z.uuid(),
    rootSha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
const phases = ["provider", "catalog", "rules", "finalize", "complete"] as const;
const states = ["pending", "verifying", "verified"] as const;
function abort(): never {
  throw Object.assign(new Error("Import mapping verification changed or stopped."), {
    name: "AbortError",
  });
}
function invalid(reason: ImportMappingVerificationError["reason"]): never {
  throw new ImportMappingVerificationError(reason);
}
function capture(value: ImportMappingVerificationInput, options: ImportMappingVerificationOptions) {
  const signal = options.signal,
    isCurrent = options.isCurrent,
    onProgress = options.onProgress;
  let stopped = false;
  function current() {
    if (stopped || signal?.aborted) {
      stopped = true;
      abort();
    }
    if (isCurrent) {
      let valid = false;
      try {
        valid = isCurrent() !== false;
      } catch {
        /* An unavailable authority predicate is not current. */
      }
      if (!valid) {
        stopped = true;
        abort();
      }
    }
  }
  current();
  const input = Object.freeze(inputSchema.parse(value));
  function checked(value: unknown, previous?: Readonly<c.ImportMappingVerificationReceipt>) {
    current();
    const parsed = c.importMappingVerificationReceipt.safeParse(value);
    if (!parsed.success) invalid("invalid");
    const receipt = parsed.data;
    if (
      receipt.id !== input.reviewId ||
      receipt.sourceJournalId !== input.sourceJournalId ||
      receipt.rootSha256 !== input.rootSha256
    )
      invalid("identity");
    const phase = phases.indexOf(receipt.phase);
    if (
      (receipt.state === "verified") !== (receipt.phase === "complete") ||
      (receipt.state === "pending" &&
        (receipt.phase !== "provider" ||
          receipt.revision !== 0 ||
          receipt.sourceItems !== 0 ||
          receipt.catalogRecords !== 0 ||
          receipt.ruleRecords !== 0)) ||
      (receipt.state !== "pending" && receipt.revision === 0) ||
      (receipt.phase === "provider" &&
        (receipt.catalogRecords !== 0 || receipt.ruleRecords !== 0)) ||
      (receipt.phase === "catalog" && receipt.ruleRecords !== 0) ||
      (phase > 0 && receipt.sourceItems === 0)
    )
      invalid("invalid");
    if (previous) {
      if (receipt.revision === previous.revision) invalid("stalled");
      if (
        !Number.isSafeInteger(previous.revision + 1) ||
        receipt.revision !== previous.revision + 1 ||
        states.indexOf(receipt.state) < states.indexOf(previous.state) ||
        phase < phases.indexOf(previous.phase) ||
        phase > phases.indexOf(previous.phase) + 1 ||
        receipt.sourceItems < previous.sourceItems ||
        receipt.catalogRecords < previous.catalogRecords ||
        receipt.ruleRecords < previous.ruleRecords ||
        (previous.phase !== "provider" && receipt.sourceItems !== previous.sourceItems) ||
        (["rules", "finalize", "complete"].includes(previous.phase) &&
          receipt.catalogRecords !== previous.catalogRecords) ||
        (["finalize", "complete"].includes(previous.phase) &&
          receipt.ruleRecords !== previous.ruleRecords)
      )
        invalid("regression");
    }
    return Object.freeze(receipt);
  }
  async function progress(receipt: Readonly<c.ImportMappingVerificationReceipt>) {
    current();
    if (onProgress) {
      await onProgress(Object.freeze({ ...receipt }));
      current();
    }
  }
  return { input, signal, current, checked, progress };
}
type Captured = ReturnType<typeof capture>;
async function inspect(api: ApiClient, frozen: Captured) {
  frozen.current();
  try {
    const result = await api.call(c.readImportMappingVerification, {
      params: { reviewId: frozen.input.reviewId },
      signal: frozen.signal,
    });
    frozen.current();
    const receipt = frozen.checked(result.verification);
    await frozen.progress(receipt);
    frozen.current();
    return receipt;
  } catch (error) {
    frozen.current();
    throw error;
  }
}
/** Read-only recovery. Even a missing/uncertain receipt never allocates another
 * request, retries a mutation or discards the user's local mapping choices. */
export async function inspectImportMappingVerification(
  api: ApiClient,
  input: ImportMappingVerificationInput,
  options: ImportMappingVerificationOptions = {},
) {
  return inspect(api, capture(input, options));
}
/** Explicit human action: read first, then advance the same UUID one bounded
 * server step at a time. Revision-only progress is valid for parser work. There
 * is no archive-size-independent total-step cap and no hidden error retry. A
 * lost reply/429/conflict is returned unchanged; a new explicit invocation must
 * begin with GET and use its fresh revision. */
export async function verifyImportMappingReview(
  api: ApiClient,
  input: ImportMappingVerificationInput,
  options: ImportMappingVerificationOptions = {},
) {
  const frozen = capture(input, options);
  let receipt = await inspect(api, frozen);
  frozen.current();
  while (receipt.state !== "verified") {
    frozen.current();
    if (!Number.isSafeInteger(receipt.revision + 1)) invalid("regression");
    try {
      const result = await api.call(c.stepImportMappingVerification, {
        params: { reviewId: frozen.input.reviewId },
        body: { rootSha256: frozen.input.rootSha256, expectedRevision: receipt.revision },
        signal: frozen.signal,
      });
      frozen.current();
      receipt = frozen.checked(result.verification, receipt);
      await frozen.progress(receipt);
      frozen.current();
    } catch (error) {
      frozen.current();
      throw error;
    }
  }
  return receipt;
}
