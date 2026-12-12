import { useSignal } from "@preact/signals";
import { Show } from "@preact/signals/utils";
import { Dialog } from "../pages/mail/Dialog.tsx";
import { useServices } from "../services.ts";
import { ReminderFields } from "./ReminderFields.tsx";
import { Alert } from "./Alert.tsx";
import { Button } from "./Button.tsx";

/** This person's reminder choices for the workspace calendar (ADR 0239). */
export function ReminderSettings({ close }: { close: () => void }) {
  const { reminders } = useServices();
  const current = reminders.settings.peek();
  const inApp = useSignal(current?.inApp ?? true),
    email = useSignal(current?.email ?? true),
    defaults = useSignal<number[]>([...(current?.defaultReminders ?? [10])]);
  return (
    <Dialog title="Reminders" close={close} className="reminder-dialog">
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          const saved = await reminders.save({
            inApp: inApp.peek(),
            email: email.peek(),
            defaultReminders: defaults.peek(),
          });
          if (saved) close();
        }}
      >
        <div class="reminder-settings">
          <label class="event-link-choice">
            <input
              type="checkbox"
              checked={inApp.value}
              onChange={(e) => (inApp.value = e.currentTarget.checked)}
            />
            Show reminders in the app
          </label>
          <label class="event-link-choice">
            <input
              type="checkbox"
              checked={email.value}
              onChange={(e) => (email.value = e.currentTarget.checked)}
            />
            Email me reminders
          </label>
          <p class="form-help">
            Email goes to your account address. Reminders in the app show while it is open.
          </p>
          <ReminderFields value={defaults} label="For new events" />
          <Show when={reminders.error}>{(error) => <Alert>{error}</Alert>}</Show>
        </div>
        <div class="dialog-actions">
          <Button variant="secondary" onClick={close}>
            Cancel
          </Button>
          <Button type="submit" busy={reminders.busy.value}>
            Save
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
