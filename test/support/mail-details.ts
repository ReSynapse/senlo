import { detailNames } from "../../src/core/contracts/mail-details.ts";
export const detailsBody =
  "Task: Review contract\nProject: RES-42\nDue date: 2026-11-02\nMeeting: 2026-11-03T10:00:00+01:00 to 2026-11-03T11:00:00+01:00\nTime zone: Europe/Brussels\nLocation: Brussels";
export function capturedDetails(text: string, mode: "ready" | "missing" | "low" = "ready") {
  const values = {
    title: "Review contract",
    projectReference: "RES-42",
    dueDate: "2026-11-02",
    startsAt: "2026-11-03T10:00:00+01:00",
    endsAt: "2026-11-03T11:00:00+01:00",
    timezone: "Europe/Brussels",
    location: "Brussels",
  };
  const answers: Record<
    string,
    { type: string; value: string | null; confidence: number; p_null: number; span?: number[] }
  > = {};
  for (const name of detailNames) {
    const value = values[name],
      start = text.indexOf(value),
      missing = mode === "missing" || start < 0;
    const type =
      name === "dueDate" ? "date" : name === "startsAt" || name === "endsAt" ? "datetime" : "text";
    answers[name] = {
      type,
      value: missing ? null : value,
      confidence: mode === "low" ? 0.5 : 0.99,
      p_null: missing ? 1 : 0.001,
      ...(type === "text" && !missing ? { span: [start, start + value.length] } : {}),
    };
    if (type !== "text")
      answers[`${name}_literal`] = {
        type: "text",
        value: missing ? null : value,
        confidence: 0.99,
        p_null: missing ? 1 : 0.001,
        ...(!missing ? { span: [start, start + value.length] } : {}),
      };
  }
  return {
    model: "clairic",
    state_text: text,
    truncated: false,
    answers,
    usage: { input_tokens: 100, output_tokens: 0 },
  };
}
