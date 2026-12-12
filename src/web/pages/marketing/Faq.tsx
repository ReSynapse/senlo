import { Plus } from "lucide-preact";

export function Faq({ items }: { items: readonly { question: string; answer: string }[] }) {
  return (
    <section aria-labelledby="faq-heading">
      <h2 id="faq-heading" class="text-2xl font-semibold">
        Questions
      </h2>
      <div class="mt-6 divide-y divide-line rounded-card border border-line bg-surface">
        {items.map((item) => (
          <details key={item.question} class="group">
            {/* The whole row toggles; the plus turns into a cross when open. */}
            <summary class="flex cursor-pointer list-none items-center justify-between gap-4 p-5 font-medium [&::-webkit-details-marker]:hidden">
              {item.question}
              <Plus
                size={16}
                aria-hidden="true"
                class="shrink-0 text-muted transition-transform group-open:rotate-45"
              />
            </summary>
            <p class="-mt-2 px-5 pb-5 text-sm text-muted">{item.answer}</p>
          </details>
        ))}
      </div>
    </section>
  );
}
