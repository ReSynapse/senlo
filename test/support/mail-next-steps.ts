import { capturedDetails } from "./mail-details.ts";
/** Synthetic contract cases. These are hand-authored captures, not model calibration. */
export const nextStepCases = [
  {
    id: "task",
    text: "Please Review contract for RES-42 by 2026-11-02.",
    expected: ["task"],
    task: "Please Review contract for RES-42 by 2026-11-02.",
    event: null,
  },
  {
    id: "meeting",
    text: "Confirmed Review contract in Brussels from 2026-11-03T10:00:00+01:00 to 2026-11-03T11:00:00+01:00, Europe/Brussels.",
    expected: ["event"],
    task: null,
    event:
      "Confirmed Review contract in Brussels from 2026-11-03T10:00:00+01:00 to 2026-11-03T11:00:00+01:00, Europe/Brussels.",
  },
  {
    id: "cancelled-meeting",
    text: "Cancelled: Review contract in Brussels from 2026-11-03T10:00:00+01:00 to 2026-11-03T11:00:00+01:00, Europe/Brussels. Do not attend.",
    expected: [],
    task: null,
    event: null,
  },
  {
    id: "completed-task",
    text: "Completed: Review contract for RES-42, due 2026-11-02. Nothing else is needed.",
    expected: [],
    task: null,
    event: null,
  },
  {
    id: "withdrawn-task",
    text: "Please disregard Review contract for RES-42 by 2026-11-02. The request has been withdrawn.",
    expected: [],
    task: null,
    event: null,
  },
  {
    id: "quoted-history",
    text: "For your records only; no action is needed.\n\n> Please Review contract for RES-42 by 2026-11-02.\n> Confirmed Review contract in Brussels from 2026-11-03T10:00:00+01:00 to 2026-11-03T11:00:00+01:00, Europe/Brussels.",
    expected: [],
    task: null,
    event: null,
  },
  {
    id: "task-first",
    text: "Priority: Please Review contract for RES-42 by 2026-11-02.\nAlso confirmed: Review contract in Brussels from 2026-11-03T10:00:00+01:00 to 2026-11-03T11:00:00+01:00, Europe/Brussels.",
    expected: ["task", "event"],
    task: "Please Review contract for RES-42 by 2026-11-02.",
    event:
      "Also confirmed: Review contract in Brussels from 2026-11-03T10:00:00+01:00 to 2026-11-03T11:00:00+01:00, Europe/Brussels.",
  },
  {
    id: "event-first",
    text: "First, confirmed Review contract in Brussels from 2026-11-03T10:00:00+01:00 to 2026-11-03T11:00:00+01:00, Europe/Brussels.\nThen please Review contract for RES-42 by 2026-11-02.",
    expected: ["event", "task"],
    task: "Then please Review contract for RES-42 by 2026-11-02.",
    event:
      "First, confirmed Review contract in Brussels from 2026-11-03T10:00:00+01:00 to 2026-11-03T11:00:00+01:00, Europe/Brussels.",
  },
] as const;

export function capturedNextSteps(
  text: string,
  intents: {
    task: string | null;
    event: string | null;
    primary: string | null;
    taskTitle?: string;
    eventTitle?: string;
  },
  mode: "ready" | "missing" | "low" = "ready",
) {
  const response = capturedDetails(text, mode);
  for (const [name, phrase] of Object.entries({
    taskIntent: intents.task,
    eventIntent: intents.event,
    primaryIntent: intents.primary,
    taskTitle: intents.task === null ? null : (intents.taskTitle ?? "Review contract"),
    eventTitle: intents.event === null ? null : (intents.eventTitle ?? "Review contract"),
  })) {
    const start = phrase === null ? -1 : text.indexOf(phrase),
      value = mode === "missing" || start < 0 ? null : phrase;
    response.answers[name] = {
      type: "text",
      value,
      confidence: mode === "low" ? 0.5 : 0.99,
      p_null: value === null ? 1 : 0.001,
      ...(value === null ? {} : { span: [start, start + value.length] }),
    };
  }
  return response;
}
