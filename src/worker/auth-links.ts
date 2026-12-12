/** Email-link callbacks: same-origin web pages, or one exact native screen per flow.
 * Better Auth's trusted-origin check alone admits any path under `<scheme>://`. */
export interface EmailLinkPolicy {
  baseURL: string;
  mobileAppScheme?: string;
  /** Expo Go uses exp://host:port/--/<screen> during local development only. */
  development: boolean;
}

const NATIVE_SCREEN = { reset: "reset-password", verification: "verified" } as const;
export type EmailLinkFlow = keyof typeof NATIVE_SCREEN;

export function emailLinkTarget(
  value: string | undefined | null,
  flow: EmailLinkFlow,
  policy: EmailLinkPolicy,
): "web" | "native" | null {
  if (!value) return "web";
  if (/^\/(?![/\\])/.test(value)) return "web";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.origin === new URL(policy.baseURL).origin && /^https?:$/.test(url.protocol)) return "web";
  if (url.username || url.password || url.search || url.hash) return null;
  const screen = NATIVE_SCREEN[flow];
  if (policy.mobileAppScheme && value === `${policy.mobileAppScheme}://${screen}`) return "native";
  if (policy.development && url.protocol === "exp:" && url.pathname === `/--/${screen}`)
    return "native";
  return null;
}

/** The reset token travels in the fragment, so it never reaches the Worker or its
 * logs. Native requests add the exact allowlisted app screen for a hand-off. */
export function resetPasswordLink(
  token: string,
  callbackURL: string | null,
  policy: EmailLinkPolicy,
) {
  const fragment = new URLSearchParams({ token });
  if (callbackURL && emailLinkTarget(callbackURL, "reset", policy) === "native")
    fragment.set("app", callbackURL);
  return `${policy.baseURL}/reset-password#${fragment}`;
}
