const PROBE_ORIGIN = "https://senlo.invalid";

/**
 * A same-origin path to continue to after sign-in, or the fallback. `?next=`
 * must not become an open redirect: browsers drop tabs/newlines and treat `\`
 * as `/`, so `/<TAB>/evil.example` would navigate off-site. Reject every
 * control, whitespace or backslash character, then require that resolving the
 * value against a probe origin stays on that origin.
 */
export function safeNext(value: string | null | undefined, fallback = "/app"): string {
  // oxlint-disable-next-line no-control-regex -- reject characters browsers strip from URLs.
  if (!value || !value.startsWith("/") || /[\s\\\x00-\x1f\x7f]/.test(value)) return fallback;
  if (value.startsWith("//")) return fallback;
  try {
    const url = new URL(value, PROBE_ORIGIN);
    if (url.origin !== PROBE_ORIGIN) return fallback;
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return fallback;
  }
}

export function withNext(path: string, next: string): string {
  return `${path}?next=${encodeURIComponent(next)}`;
}

/** Leaves the SPA for an external page such as Polar checkout. */
export function openExternal(url: string) {
  location.assign(url);
}
