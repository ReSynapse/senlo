/** Pages whose document policy admits Turnstile (public/_headers, ADR 0155). */
export const HUMAN_CHECK_PAGES = ["/sign-up", "/verify-email", "/forgot-password"];
/** Links to those pages load a fresh document, so the browser applies their policy. */
export const CLIENT_ROUTED = new RegExp(`^(?!(?:${HUMAN_CHECK_PAGES.join("|")})(?:[?#]|$))`);

/** Cloudflare requires this exact URL; it must not be bundled, proxied or cached. */
const SCRIPT = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

export interface Turnstile {
  render(
    container: HTMLElement,
    options: {
      sitekey: string;
      action?: string;
      theme?: "auto" | "light" | "dark";
      size?: "normal" | "flexible" | "compact";
      callback?: (token: string) => void;
      "expired-callback"?: () => void;
      "error-callback"?: (code: string) => boolean | void;
    },
  ): string | undefined;
  reset(widget: string): void;
  remove(widget: string): void;
}
declare global {
  interface Window {
    turnstile?: Turnstile;
  }
}

let loading: Promise<Turnstile> | null = null;
export function loadTurnstile(): Promise<Turnstile> {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  loading ??= new Promise<Turnstile>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = SCRIPT;
    script.async = true;
    script.addEventListener("load", () =>
      window.turnstile ? resolve(window.turnstile) : reject(new Error("Turnstile missing")),
    );
    script.addEventListener("error", () => {
      script.remove();
      loading = null;
      reject(new Error("Turnstile unavailable"));
    });
    document.head.appendChild(script);
  });
  return loading;
}
