import { useSignal } from "@preact/signals-react";

/**
 * Remembers which button started a model's shared busy work, so only that button shows the
 * spinner (DESIGN.md "Loading") while the others are merely disabled. Mirrors web's
 * `usePressed` (src/web/lib/pressed.ts).
 *
 *   const pressed = usePressed();
 *   <Button busy={pressed.busy("save", model.busy.value)} onPress={() => pressed.press("save", () => model.save())} />
 *
 * Return the action's promise: the button lets go once it settles.
 */
export function usePressed() {
  const key = useSignal<string | null>(null);
  return {
    /** Marks `name` as the pressed button, then runs its action. */
    press<T>(name: string, action: () => T): T {
      key.value = name;
      const result = action();
      if (result instanceof Promise) {
        const release = () => {
          if (key.peek() === name) key.value = null;
        };
        result.then(release, release);
      }
      return result;
    },
    /** Whether `name` started the work that is `running`. */
    busy(name: string, running: boolean) {
      return running && key.value === name;
    },
  };
}
