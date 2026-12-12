import { BUTTON_CLASSES } from "./Button.tsx";
import type { ComponentChildren } from "preact";
import { Show } from "@preact/signals/utils";
import { useLocation } from "preact-iso";
import { useServices } from "../services.ts";
import { ReSynapseMark } from "./BrandMark.tsx";
import { surfaces } from "../lib/surfaces.ts";

const PRODUCT = import.meta.env.VITE_PRODUCT_NAME;
/** Pages that already lead to sign-in; a header link there would only repeat it. */
const AUTH_PATHS = ["/sign-in", "/sign-up", "/forgot-password", "/reset-password", "/verify-email"];

/** The frame of the pages outside the app. A single-owner build (ADR 0254) has no public
 * site, so it offers only Sign in and drops the Sign up button and the footer links. */
export function MarketingLayout({ children }: { children: ComponentChildren }) {
  const { session } = useServices();
  const { path } = useLocation();
  return (
    <div class="flex min-h-dvh flex-col overflow-x-clip">
      <header class="border-b border-line bg-surface">
        <nav
          class="mx-auto flex h-14 max-w-5xl items-center justify-between px-4"
          aria-label="Main"
        >
          <a
            href="/"
            class="flex items-center gap-2 font-display text-lg font-semibold tracking-tight"
          >
            <ReSynapseMark size={26} />
            {PRODUCT}
          </a>
          <div class="flex items-center gap-1">
            <Show
              when={session.isSignedIn}
              fallback={
                <>
                  {AUTH_PATHS.includes(path) ? null : (
                    <a href="/sign-in" class={BUTTON_CLASSES.ghost}>
                      Sign in
                    </a>
                  )}
                  {surfaces.publicSite ? (
                    <a href="/sign-up" class={BUTTON_CLASSES.primary}>
                      Sign up
                    </a>
                  ) : null}
                </>
              }
            >
              <a href="/app" class={BUTTON_CLASSES.primary}>
                Open app
              </a>
            </Show>
          </div>
        </nav>
      </header>
      <main class="mx-auto w-full max-w-5xl flex-1 px-4 py-10">{children}</main>
      {surfaces.publicSite ? (
        <footer class="border-t border-line">
          <div class="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-2 px-4 py-6 text-sm text-muted">
            <span>
              © {new Date().getFullYear()} {PRODUCT}
            </span>
            <nav aria-label="Footer" class="flex flex-wrap gap-4">
              <a href="/pricing" class="hover:text-ink">
                Pricing
              </a>
              <a href="/sign-in" class="hover:text-ink">
                Sign in
              </a>
              <a href="/terms" class="hover:text-ink">
                Terms
              </a>
              <a href="/privacy" class="hover:text-ink">
                Privacy
              </a>
              <a href="/acceptable-use" class="hover:text-ink">
                Acceptable use
              </a>
            </nav>
          </div>
        </footer>
      ) : null}
    </div>
  );
}
