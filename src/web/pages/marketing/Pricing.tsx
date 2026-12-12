import { usePublicHead } from "../../lib/head.ts";
import { Faq } from "./Faq.tsx";
import { faq } from "./content.ts";
export function Pricing() {
  usePublicHead("/pricing");
  return (
    <div class="flex flex-col gap-16">
      <section>
        <h1 class="text-3xl font-semibold">Pricing</h1>
        <p class="mt-4 text-muted">
          ReSynapse Mail is free during the friends and family beta. There is nothing to buy and no
          card to add.
        </p>
        <p class="mt-4 text-muted">Any paid plan will be announced before it starts.</p>
        <a href="/sign-up" class="primary-button mt-6">
          Join the beta
        </a>
      </section>
      <Faq items={faq} />
    </div>
  );
}
