import type { ComponentChildren } from "preact";
import { useRef } from "preact/hooks";
import { useSignal } from "@preact/signals";
import { choiceTime, localInputValue, type LaterChoice } from "../../core/mail-later.ts";

/**
 * A quiet popover of times: a few presets and a date-and-time picker. Used by
 * Schedule send. The native popover closes on Escape and outside clicks.
 */
export function LaterMenu({
  id,
  label,
  choices,
  pickLabel,
  onPick,
  disabled,
  buttonClass,
  icon,
  footer,
}: {
  id: string;
  label: string;
  choices: () => LaterChoice[];
  pickLabel: string;
  onPick: (at: number) => void;
  disabled?: boolean;
  buttonClass: string;
  icon: ComponentChildren;
  footer?: ComponentChildren;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const options = useSignal<LaterChoice[]>([]);
  const custom = useSignal("");
  const problem = useSignal("");
  function place() {
    const anchor = button.current?.getBoundingClientRect(),
      panel = menu.current;
    if (!anchor || !panel) return;
    const left = Math.min(anchor.left, window.innerWidth - panel.offsetWidth - 8);
    panel.style.left = `${Math.max(8, left)}px`;
    const below = anchor.bottom + 6;
    panel.style.top =
      below + panel.offsetHeight > window.innerHeight - 8
        ? `${Math.max(8, anchor.top - panel.offsetHeight - 6)}px`
        : `${below}px`;
  }
  function pick(at: number) {
    menu.current?.hidePopover();
    onPick(at);
  }
  return (
    <>
      <button
        ref={button}
        type="button"
        class={buttonClass}
        aria-label={label}
        data-tip={label}
        popovertarget={id}
        disabled={disabled}
      >
        {icon}
      </button>
      <div
        ref={menu}
        id={id}
        class="later-menu"
        popover="auto"
        aria-label={label}
        onKeyDown={(event) => {
          // Escape closes only the menu, not the composer or reader behind it.
          if (event.key !== "Escape") return;
          event.stopPropagation();
          event.preventDefault();
          menu.current?.hidePopover();
          button.current?.focus();
        }}
        onToggle={(event) => {
          if (event.newState !== "open") return;
          const next = choices();
          options.value = next;
          custom.value = localInputValue(next[0]?.at ?? Date.now() + 3_600_000);
          problem.value = "";
          requestAnimationFrame(place);
        }}
      >
        <p class="later-title">{label}</p>
        {options.value.map((choice) => (
          <button
            key={choice.at}
            type="button"
            class="later-choice"
            onClick={() => pick(choice.at)}
          >
            <span>{choice.label}</span>
            <time dateTime={new Date(choice.at).toISOString()}>{choiceTime(choice.at)}</time>
          </button>
        ))}
        <form
          class="later-custom"
          onSubmit={(event) => {
            event.preventDefault();
            const at = new Date(custom.peek()).getTime();
            if (!Number.isFinite(at) || at <= Date.now()) {
              problem.value = "Pick a time in the future.";
              return;
            }
            pick(at);
          }}
        >
          <input
            type="datetime-local"
            aria-label={pickLabel}
            value={custom.value}
            min={localInputValue(Date.now())}
            onInput={(event) => (custom.value = event.currentTarget.value)}
          />
          <button type="submit" class="secondary-button">
            Set
          </button>
        </form>
        {problem.value && (
          <p class="later-problem" role="alert">
            {problem.value}
          </p>
        )}
        {footer}
      </div>
    </>
  );
}
