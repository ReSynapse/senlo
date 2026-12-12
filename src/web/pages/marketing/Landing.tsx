import { useSignalEffect } from "@preact/signals";
import { useRef } from "preact/hooks";
import { ArrowUpRight, BadgeCheck, Check, Lock } from "lucide-preact";
import { usePublicHead } from "../../lib/head.ts";
import { Faq } from "./Faq.tsx";
import { HeroConversation } from "./HeroConversation.tsx";
import { assistant, closing, faq, features, hero, promises, sample } from "./content.ts";

const sorted = [
  {
    name: "Lumen Billing",
    subject: "Invoice #1042",
    tone: "amber",
    tag: "Invoices",
  },
  {
    name: sample.person.name,
    subject: sample.subject,
    tone: "sage",
    tag: "Clients",
  },
  {
    name: "Product Weekly",
    subject: "What shipped this week",
    tone: "rose",
    tag: "Updates",
  },
  {
    name: "Harbor Print",
    subject: "Receipt for your order",
    tone: "amber",
    tag: "Invoices",
  },
];

function Categories() {
  return (
    <div class="landing-vignette" aria-hidden="true">
      <p class="landing-rule">
        <i class="landing-dot tone-amber" />
        <strong>Invoices</strong> bills, receipts and payment reminders
      </p>
      {sorted.map((row, index) => (
        <span key={row.subject} class="landing-sorted" style={{ "--i": index }}>
          <strong>{row.name}</strong>
          <span>{row.subject}</span>
          <em class={`tone-${row.tone}`}>{row.tag}</em>
        </span>
      ))}
    </div>
  );
}

function Calendar() {
  return (
    <div class="landing-vignette landing-day" aria-hidden="true">
      <p class="landing-day-name">
        Thursday <span>7</span>
      </p>
      {["13:00", "14:00", "15:00", "16:00"].map((hour) => (
        <span key={hour} class="landing-hour">
          {hour}
        </span>
      ))}
      <div class="landing-slot">
        <strong>{sample.event.title}</strong>
        <span>14:00–15:00</span>
        <em>
          <ArrowUpRight size={13} /> {sample.subject}
        </em>
      </div>
    </div>
  );
}

function Domain() {
  return (
    <div class="landing-vignette landing-domain" aria-hidden="true">
      <p class="landing-address">
        <span>hello@yourcompany.com</span>
      </p>
      <p class="landing-verified">
        <BadgeCheck size={16} /> DNS verified
      </p>
      <p class="landing-team">
        <i class="landing-avatar tone-violet">AM</i>
        <i class="landing-avatar tone-blue">JK</i>
        <i class="landing-avatar tone-rose">SL</i>
        Shared inbox · 3 teammates
      </p>
    </div>
  );
}

const words = hero.title.split(" ");
const vignettes = {
  categories: Categories,
  calendar: Calendar,
  domain: Domain,
};

export function Landing() {
  usePublicHead("/");
  const root = useRef<HTMLDivElement>(null);
  // Sections rise in as they scroll into view; without an observer they simply show.
  useSignalEffect(() => {
    const element = root.current;
    if (!element || !("IntersectionObserver" in globalThis)) return;
    const targets = [...element.querySelectorAll(".reveal")];
    // Showing one section also shows any a fast scroll jumped past.
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          for (const target of targets.slice(0, targets.indexOf(entry.target) + 1)) {
            target.classList.add("is-shown");
            observer.unobserve(target);
          }
        }
      },
      { rootMargin: "0px 0px -10% 0px" },
    );
    for (const target of targets) observer.observe(target);
    element.classList.add("is-animated");
    return () => observer.disconnect();
  });

  return (
    <div ref={root} class="landing">
      <section class="landing-hero">
        <h1 class="landing-title">
          {words.map((word, index) => [
            <span
              key={index}
              class={index === words.length - 1 ? "is-accent" : undefined}
              style={{ "--i": index }}
            >
              {word}
            </span>,
            index < words.length - 1 ? " " : null,
          ])}
        </h1>
        <p class="landing-lede">{hero.body}</p>
        <div class="landing-actions">
          <a href={hero.primary.href} class="landing-button">
            {hero.primary.label}
          </a>
          <a href={hero.secondary.href} class="landing-button is-quiet">
            {hero.secondary.label}
          </a>
        </div>
        <p class="landing-note">{hero.note}</p>
        <HeroConversation />
      </section>

      <section aria-labelledby="features-heading" class="landing-features">
        <h2 id="features-heading" class="sr-only">
          What ReSynapse Mail does
        </h2>
        {features.map((feature) => {
          const Vignette = vignettes[feature.id as keyof typeof vignettes];
          return (
            <article key={feature.id} class="landing-feature reveal">
              <div>
                <h3>{feature.title}</h3>
                <p>{feature.body}</p>
              </div>
              <Vignette />
            </article>
          );
        })}
      </section>

      <section aria-labelledby="assistant-heading" class="landing-ink">
        <div class="landing-ink-inner reveal">
          <div>
            <h2 id="assistant-heading">{assistant.title}</h2>
            <p>{assistant.body}</p>
          </div>
          <div class="landing-grant">
            <p class="landing-grant-title">Your assistant can</p>
            <ul>
              {assistant.allowed.map((item) => (
                <li key={item}>
                  <Check size={16} strokeWidth={2.4} aria-hidden="true" /> {item}
                </li>
              ))}
            </ul>
            <p class="landing-grant-kept">
              <Lock size={15} aria-hidden="true" />
              <span>{assistant.kept}</span>
              <em>Always a person</em>
            </p>
          </div>
        </div>
      </section>

      <section aria-label="Our promises" class="landing-promises reveal">
        {promises.map((promise) => (
          <p key={promise}>{promise}</p>
        ))}
        <a href="/privacy">
          Read the privacy policy <ArrowUpRight size={14} aria-hidden="true" />
        </a>
      </section>

      <Faq items={faq} />

      <section class="landing-closing reveal" aria-labelledby="closing-heading">
        <h2 id="closing-heading">{closing.title}</h2>
        <div class="landing-actions">
          <a href={hero.primary.href} class="landing-button">
            {hero.primary.label}
          </a>
          <a href={hero.secondary.href} class="landing-button is-quiet">
            {hero.secondary.label}
          </a>
        </div>
      </section>
    </div>
  );
}
