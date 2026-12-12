import { mailWebUrl } from "../../core/mail-html-policy.ts";
import { useSignal, useSignalEffect } from "@preact/signals";
import { useLocation } from "preact-iso";
import { Alert } from "../components/Alert.tsx";
import { BUTTON_CLASSES, Button } from "../components/Button.tsx";
import { Card } from "../components/Card.tsx";
import { usePageTitle } from "../lib/head.ts";

/** Mail links carry the destination in the fragment; older links used the query. */
function destination(query: Record<string, string>) {
  const fragment = new URLSearchParams(window.location.hash.slice(1));
  const source = fragment.has("url") ? fragment : new URLSearchParams(query);
  return { url: source.get("url") ?? "", shown: source.get("shown") ?? "" };
}

/** A mail link whose text named another site lands here before leaving senlo. */
export function LinkCheck() {
  usePageTitle("Check this link");
  const { query } = useLocation();
  const link = useSignal(destination(query));
  // The destination may hold a one-time token; keep it out of browser history.
  useSignalEffect(() => {
    if (window.location.search || window.location.hash)
      window.history.replaceState(window.history.state, "", window.location.pathname);
  });
  const target = mailWebUrl(link.value.url);
  const shown = link.value.shown;
  return (
    <div class="mx-auto max-w-sm">
      <Card>
        <h1 class="mb-6 text-xl font-semibold">Check this link</h1>
        <div class="flex flex-col gap-4">
          {target ? (
            <>
              <Alert>
                The message showed <strong>{shown || "another site"}</strong>, but this link opens{" "}
                <strong>{target.hostname}</strong>.
              </Alert>
              <p class="break-all font-mono text-sm text-muted">{target.href}</p>
              <div class="flex flex-wrap justify-end gap-3">
                <Button variant="secondary" onClick={() => window.close()}>
                  Close
                </Button>
                <a
                  class={BUTTON_CLASSES.secondary}
                  href={target.href}
                  rel="noopener noreferrer"
                  referrerpolicy="no-referrer"
                >
                  Open {target.hostname}
                </a>
              </div>
            </>
          ) : (
            <>
              <Alert>This link can't be opened.</Alert>
              <a href="/app" class="text-sm text-accent underline">
                Back to your inbox
              </a>
            </>
          )}
        </div>
      </Card>
    </div>
  );
}
