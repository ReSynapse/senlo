export class AccountProtectionError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 403 | 409 | 429 = 403,
  ) {
    super(message);
    this.name = "AccountProtectionError";
  }
}
