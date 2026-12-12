import { useModel } from "@preact/signals";
import { For } from "@preact/signals/utils";
import type { ReadonlySignal, Signal } from "@preact/signals-core";
import { useId } from "preact/hooks";
import type { ApiClient } from "../../core/api/client.ts";
import type { Contact } from "../../core/contracts/contacts.ts";
import { ContactSuggestionsModel } from "../../core/models/contacts.ts";

/** A recipient list input that suggests people as the current recipient is typed. */
export function RecipientInput({
  label,
  api,
  context,
  value,
  invalid,
  describedBy,
  placeholder,
}: {
  /** The field's name; its suggestions sit inside the same label element. */
  label: string;
  api: ApiClient;
  context: ReadonlySignal<string | null>;
  value: Signal<string>;
  invalid: boolean;
  describedBy: string | undefined;
  placeholder?: string;
}) {
  const suggestions = useModel(() => new ContactSuggestionsModel(api, context));
  const listId = useId(),
    optionId = (index: number) => `${listId}-${index}`;
  const { results, active, open } = suggestions;
  function choose(input: HTMLInputElement, index: number) {
    const next = suggestions.choose(index, input.value, input.selectionStart ?? input.value.length);
    if (!next) return;
    value.value = next.value;
    input.value = next.value;
    input.setSelectionRange(next.caret, next.caret);
  }
  return (
    <span class="recipient-field">
      <input
        type="text"
        inputMode="email"
        autoCapitalize="none"
        autoComplete="off"
        spellcheck={false}
        maxLength={16384}
        value={value.value}
        placeholder={placeholder}
        role="combobox"
        aria-label={label}
        aria-autocomplete="list"
        aria-expanded={open.value}
        aria-controls={listId}
        aria-activedescendant={open.value && active.value >= 0 ? optionId(active.value) : undefined}
        aria-invalid={invalid ? "true" : undefined}
        aria-describedby={describedBy}
        onInput={(e) => {
          const input = e.currentTarget;
          value.value = input.value;
          suggestions.input(input.value, input.selectionStart ?? input.value.length);
        }}
        onKeyDown={(e) => {
          if (!open.peek()) return;
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            suggestions.move(e.key === "ArrowDown" ? 1 : -1);
          } else if ((e.key === "Enter" || e.key === "Tab") && active.peek() >= 0) {
            e.preventDefault();
            choose(e.currentTarget, active.peek());
          } else if (e.key === "Escape") {
            // Closes the list only; the editor stays open.
            e.preventDefault();
            e.stopPropagation();
            suggestions.close();
          }
        }}
        onBlur={() => suggestions.close()}
      />
      <ul
        id={listId}
        role="listbox"
        aria-label="Suggestions"
        class="recipient-suggestions"
        hidden={!open.value}
      >
        <For each={results}>
          {(contact, index) => (
            <Suggestion
              id={optionId(index)}
              contact={contact}
              selected={active}
              index={index}
              onChoose={(item) => {
                const input = item
                  .closest(".recipient-field")
                  ?.querySelector<HTMLInputElement>("input");
                if (input) choose(input, index);
              }}
            />
          )}
        </For>
      </ul>
    </span>
  );
}

function Suggestion({
  id,
  contact,
  selected,
  index,
  onChoose,
}: {
  id: string;
  contact: Contact;
  selected: Signal<number>;
  index: number;
  onChoose: (item: HTMLElement) => void;
}) {
  return (
    <li
      id={id}
      role="option"
      aria-selected={selected.value === index}
      // Pressing keeps focus in the field; the click chooses like Enter.
      onMouseDown={(e) => e.preventDefault()}
      onClick={(e) => onChoose(e.currentTarget)}
      onMouseEnter={() => (selected.value = index)}
    >
      <span class="recipient-suggestion-name">{contact.name || contact.address}</span>
      {contact.name ? <span class="recipient-suggestion-address"> · {contact.address}</span> : null}
    </li>
  );
}
