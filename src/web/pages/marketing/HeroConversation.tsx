import { useComputed, useSignal, useSignalEffect } from "@preact/signals";
import { Show } from "@preact/signals/utils";
import { CalendarDays, Inbox, Pencil, RotateCcw, Send } from "lucide-preact";
import { sample } from "./content.ts";

// 0 their message, 1 drafting, 2 draft waits for a person, 3 sent, 4 event linked.
type Stage = 0 | 1 | 2 | 3 | 4;
const ADVANCE: Partial<Record<Stage, number>> = { 0: 1100, 1: 1900, 3: 900 };

const reducedMotion = () => globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

const rows = [
  {
    name: sample.person.name,
    subject: sample.subject,
    tone: "sage",
    tag: "Clients",
  },
  {
    name: "Lumen Billing",
    subject: "Invoice #1042",
    tone: "amber",
    tag: "Invoices",
  },
  { name: "Theo Marsh", subject: "Brand review notes", tone: "blue", tag: "" },
  {
    name: "Product Weekly",
    subject: "What shipped this week",
    tone: "rose",
    tag: "Updates",
  },
];

/** The hero's example thread: an assistant drafts, the visitor presses Send. */
export function HeroConversation() {
  // The prerendered page starts at 0; reduced motion jumps to the waiting draft once hydrated.
  const stage = useSignal<Stage>(0);
  const caption = useComputed(() => sample.captions[stage.value]);
  const drafting = useComputed(() => stage.value === 1);
  const waiting = useComputed(() => stage.value === 2);
  const replied = useComputed(() => stage.value >= 2);
  const sent = useComputed(() => stage.value >= 3);
  const linked = useComputed(() => stage.value === 4);
  useSignalEffect(() => {
    if (reducedMotion() && stage.peek() === 0) stage.value = 2;
  });
  useSignalEffect(() => {
    const current = stage.value;
    const delay = ADVANCE[current];
    if (delay === undefined) return;
    const timer = setTimeout(() => (stage.value = (current + 1) as Stage), delay);
    return () => clearTimeout(timer);
  });

  return (
    <figure class="landing-scene" aria-label="Example conversation">
      <figcaption class="landing-caption" aria-live="polite">
        {caption}
      </figcaption>
      <div class="landing-window">
        <div class="landing-rail" aria-hidden="true">
          <span class="landing-rail-brand">ReSynapse</span>
          <span class="landing-rail-compose">
            <Pencil size={14} strokeWidth={2.2} /> Compose
          </span>
          <span class="landing-rail-item is-active">
            <Inbox size={15} /> Inbox <b>4</b>
          </span>
          <span class="landing-rail-item">
            <Pencil size={15} /> Drafts
            <Show when={waiting}>
              <b>1</b>
            </Show>
          </span>
          <span class="landing-rail-item">
            <Send size={15} /> Sent
          </span>
          <span class="landing-rail-item">
            <CalendarDays size={15} /> Calendar
          </span>
          <span class="landing-rail-heading">Categories</span>
          <span class="landing-rail-item">
            <i class="landing-dot tone-sage" /> Clients
          </span>
          <span class="landing-rail-item">
            <i class="landing-dot tone-amber" /> Invoices
          </span>
          <span class="landing-rail-item">
            <i class="landing-dot tone-rose" /> Updates
          </span>
        </div>
        <div class="landing-list" aria-hidden="true">
          <span class="landing-search">Search mail</span>
          {rows.map((row, index) => (
            <span key={row.subject} class={index === 0 ? "landing-row is-open" : "landing-row"}>
              <i class={`landing-avatar tone-${row.tone}`}>
                {row.name
                  .split(" ")
                  .map((part) => part[0])
                  .join("")}
              </i>
              <span>
                <strong>{row.name}</strong>
                <span>{row.subject}</span>
                {row.tag && (
                  <em>
                    <i class={`landing-dot tone-${row.tone}`} /> {row.tag}
                  </em>
                )}
              </span>
            </span>
          ))}
        </div>
        <div class="landing-reader">
          <div class="landing-subject">
            <span>{sample.subject}</span>
            <em>
              <i class="landing-dot tone-sage" /> {sample.category}
            </em>
          </div>
          <div class="landing-thread">
            <div class="landing-message">
              <div class="landing-byline">
                <i class="landing-avatar tone-sage">{sample.person.initials}</i>
                <strong>{sample.person.name}</strong>
                <span>{sample.person.time}</span>
              </div>
              <p class="landing-bubble">{sample.theirs}</p>
            </div>
            <Show when={drafting}>
              <p class="landing-typing" aria-hidden="true">
                <i />
                <i />
                <i />
              </p>
            </Show>
            <Show when={replied}>
              <div class="landing-message is-mine">
                <p class="landing-label">{sent.value ? "You · 09:14" : "Draft · not sent"}</p>
                <p class={sent.value ? "landing-bubble is-mine" : "landing-bubble is-draft"}>
                  {sample.draft}
                </p>
                <Show
                  when={sent}
                  fallback={
                    <button
                      type="button"
                      class="landing-send"
                      onClick={() => (stage.value = 3)}
                      aria-label="Send the example reply"
                    >
                      <Send size={15} strokeWidth={2.2} aria-hidden="true" /> Send
                    </button>
                  }
                >
                  <button type="button" class="landing-replay" onClick={() => (stage.value = 0)}>
                    <RotateCcw size={13} aria-hidden="true" /> Replay
                  </button>
                </Show>
              </div>
            </Show>
            <Show when={linked}>
              <div class="landing-event">
                <CalendarDays size={16} aria-hidden="true" />
                <span>
                  <strong>{sample.event.title}</strong>
                  <span>{sample.event.when}</span>
                </span>
                <em>Linked</em>
              </div>
            </Show>
          </div>
        </div>
      </div>
    </figure>
  );
}
