import { usePageTitle } from "../lib/head.ts";

export function NotFound() {
  usePageTitle("Page not found");
  return (
    <section class="py-12 text-center">
      <h1 class="text-xl font-semibold">Page not found</h1>
      <p class="mt-2 text-sm text-muted">
        <a href="/" class="underline">
          Go home
        </a>
      </p>
    </section>
  );
}
