import type { PasswordResetLink } from "../models/password-recovery.ts";

export type NativeAuthCallback =
  | { kind: "reset"; link: PasswordResetLink }
  | { kind: "verification"; invalid: boolean };

/** Only configured callback addresses can select an auth screen. Tokens stay out of UI/logs. */
export function nativeAuthCallback(
  input: string,
  callbacks: { reset: string; verification: string },
): NativeAuthCallback | null {
  if (input.length > 4096) return null;
  try {
    const url = new URL(input);
    if (url.username || url.password || url.hash) return null;
    const matches = (value: string) => {
      const expected = new URL(value);
      return (
        url.protocol === expected.protocol &&
        url.host === expected.host &&
        url.pathname === expected.pathname
      );
    };
    if (matches(callbacks.reset)) {
      const token = url.searchParams.get("token");
      return {
        kind: "reset",
        link: {
          token,
          invalid:
            url.searchParams.has("error") ||
            url.searchParams.getAll("token").length !== 1 ||
            !token ||
            token.length > 2048,
        },
      };
    }
    if (matches(callbacks.verification))
      return { kind: "verification", invalid: url.searchParams.has("error") };
    return null;
  } catch {
    return null;
  }
}
