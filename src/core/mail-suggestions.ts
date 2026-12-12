import type { Mail } from "./contracts/mail.ts";
import { eventInput } from "./contracts/mail.ts";
import type { MailDetail } from "./contracts/mail-details.ts";
import type { MailNextStepsReceipt } from "./contracts/mail-next-steps.ts";
import { archiveSha256 } from "./archive-hash.ts";
import { usableDetail } from "./mail-details.ts";
import { validMailNextSteps, primaryNextStep } from "./mail-next-steps.ts";

export interface SuggestedTask {
  title: string;
  notes: string;
  dueDate: string | null;
}
export interface SuggestedEvent {
  title: string;
  start: string;
  end: string;
  timezone: string;
  location: string;
}
export type SuggestedMail = Mail & {
  suggestedTask?: SuggestedTask;
  suggestedEvent?: SuggestedEvent;
  suggestionQuotes?: string[];
};
export interface SuggestionCapabilities {
  task: boolean;
  taskDueDate: boolean;
  calendar: boolean;
}
export type MailSuggestion =
  | {
      id: "task";
      label: "Review task";
      destination: "Notion";
      reason: string;
      quotes: string[];
      values: SuggestedTask;
    }
  | {
      id: "event";
      label: "Review meeting";
      destination: "Calendar";
      reason: string;
      quotes: string[];
      values: SuggestedEvent;
    };
export function suggestionSourceText(source: Pick<Mail, "subject" | "text">) {
  return `Subject: ${source.subject}\n\n${source.text}`;
}
export function eligibleSuggestionSource(source: Mail) {
  const text = suggestionSourceText(source);
  return (
    Number.isFinite(Date.parse(source.receivedAt)) &&
    !source.isDemo &&
    source.originFolder !== "drafts" &&
    !source.contentTruncated &&
    text.isWellFormed() &&
    text.length <= 16_384 &&
    new TextEncoder().encode(text).byteLength <= 16_384
  );
}
/** Evidence informs a draft. Only registered review flows can execute it. */
export function mailSuggestions(
  source: Mail,
  receipt: MailNextStepsReceipt | null,
  capabilities: SuggestionCapabilities,
): MailSuggestion[] {
  if (
    !eligibleSuggestionSource(source) ||
    receipt?.state !== "ready" ||
    receipt.reason !== null ||
    !receipt.extractionId ||
    receipt.revision === null ||
    receipt.mailId !== source.id ||
    !receipt.evidence
  )
    return [];
  const text = suggestionSourceText(source),
    evidence = receipt.evidence;
  if (
    evidence.binding.mailId !== source.id ||
    evidence.binding.referenceDate !== new Date(source.receivedAt).toISOString().slice(0, 10) ||
    evidence.binding.contentSha256 !== archiveSha256(new TextEncoder().encode(text)) ||
    !validMailNextSteps(evidence, text)
  )
    return [];
  const facts = evidence.facts;
  const field = (value: MailDetail | null) => (usableDetail(value) ? value : null);
  const title = field(facts.taskTitle),
    eventTitle = field(facts.eventTitle),
    due = field(facts.dueDate),
    project = field(facts.projectReference),
    start = field(facts.startsAt),
    end = field(facts.endsAt),
    zone = field(facts.timezone),
    location = field(facts.location),
    taskIntent = field(evidence.intents.taskIntent),
    eventIntent = field(evidence.intents.eventIntent);
  const quotes = (values: (MailDetail | null)[]) => [
    ...new Set(
      values
        .filter((value): value is MailDetail => value !== null)
        .map((value) => value.literal.text),
    ),
  ];
  const result: MailSuggestion[] = [];
  if (capabilities.calendar && eventIntent && start && end && zone) {
    const values = {
      title: eventTitle?.value || source.subject,
      start: new Date(start.value).toISOString(),
      end: new Date(end.value).toISOString(),
      timezone: zone.value,
      location: location?.value || "",
    };
    const parsed = eventInput.safeParse({ ...values, attendees: "", sourceMailId: source.id });
    if (parsed.success)
      result.push({
        id: "event",
        label: "Review meeting",
        destination: "Calendar",
        reason: "A current meeting request and its time zone are present.",
        quotes: quotes([eventIntent, start, end, zone, eventTitle, location]),
        values: {
          title: parsed.data.title,
          start: parsed.data.start,
          end: parsed.data.end,
          timezone: parsed.data.timezone,
          location: parsed.data.location,
        },
      });
  }
  if (capabilities.task && taskIntent && title) {
    const notes = [
      project ? `Project reference: ${project.value}` : "",
      due && !capabilities.taskDueDate ? `Due date: ${due.value}` : "",
    ]
      .filter(Boolean)
      .join("\n");
    result.push({
      id: "task",
      label: "Review task",
      destination: "Notion",
      reason: due
        ? "An outstanding task request and due date are present."
        : project
          ? "An outstanding task request and project reference are present."
          : "This message contains an outstanding task request.",
      quotes: quotes([taskIntent, title, due, project]),
      values: {
        title: title.value,
        notes,
        dueDate: capabilities.taskDueDate ? (due?.value ?? null) : null,
      },
    });
  }
  if (result.length > 1) {
    const primary = primaryNextStep(evidence);
    if (primary)
      result.sort((left, right) => Number(right.id === primary) - Number(left.id === primary));
  }
  return result;
}
