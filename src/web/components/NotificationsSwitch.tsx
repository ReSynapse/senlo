import { useSignal } from "@preact/signals";
import { Bell } from "lucide-preact";
import type { PushNotificationsModel, PushState } from "../../core/models/push-notifications.ts";

const HINTS: Record<Exclude<PushState, "hidden">, string> = {
  on: "Shows new mail and calendar reminders on this device.",
  off: "Shows new mail and calendar reminders on this device.",
  denied: "Blocked for ReSynapse Mail in this browser. Allow notifications in its site settings.",
  "needs-install":
    "On iPhone and iPad, add ReSynapse Mail to your Home Screen first: Share, then Add to Home Screen.",
  unsupported: "This browser cannot show notifications.",
};

/** New-mail notifications for this browser or installed app (ADR 0223). A device
 * choice like the keyboard switch beside it; absent where notifications are not offered. */
export function NotificationsSwitch({ model }: { model: PushNotificationsModel }) {
  // What the person just chose, shown while the change is in progress.
  const wanted = useSignal<boolean | null>(null);
  const state = model.state.value;
  if (state === "hidden") return null;
  const usable = state === "on" || state === "off";
  return (
    <>
      <label class="settings-switch">
        <Bell size={16} aria-hidden="true" />
        <span>Notifications</span>
        <input
          type="checkbox"
          role="switch"
          aria-describedby="notifications-hint"
          checked={wanted.value ?? state === "on"}
          disabled={!usable || model.busy.value}
          onChange={async (event) => {
            const input = event.currentTarget;
            wanted.value = input.checked;
            await (input.checked ? model.turnOn() : model.turnOff());
            wanted.value = null;
            // A refused or failed change puts the switch back.
            input.checked = model.state.peek() === "on";
          }}
        />
      </label>
      <p id="notifications-hint" class="settings-hint">
        {HINTS[state]}
      </p>
      {model.error.value && (
        <p class="settings-hint" role="alert">
          {model.error.value}
        </p>
      )}
    </>
  );
}
