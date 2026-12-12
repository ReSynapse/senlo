import {
  mailNextStepsEvidenceSchema,
  nextStepIntentNames,
  nextStepTitleNames,
  type MailNextStepsEvidence,
} from "./contracts/mail-next-steps.ts";
import { validMailDetails, validDetailValue, usableDetail } from "./mail-details.ts";
import { validExtractionLiteral } from "./mail-extraction.ts";

/** Semantic interpretation remains reviewable model output, never action authority. */
export function validMailNextSteps(value: unknown, text: string): value is MailNextStepsEvidence {
  const parsed = mailNextStepsEvidenceSchema.safeParse(value);
  if (!parsed.success) return false;
  const evidence = parsed.data;
  const { taskTitle: _taskTitle, eventTitle: _eventTitle, ...details } = evidence.facts;
  if (
    !validMailDetails(
      {
        binding: {
          ...evidence.binding,
          schemaRevision: "mail-details-v1",
          adapterRevision: "clairic-details-v1",
        },
        facts: details,
      },
      text,
    )
  )
    return false;
  return (
    nextStepTitleNames.every((name) => {
      const field = evidence.facts[name];
      return (
        field === null ||
        (validDetailValue("title", field.value) &&
          field.value === field.literal.text &&
          validExtractionLiteral(field.literal, text))
      );
    }) &&
    nextStepIntentNames.every((name) => {
      const field = evidence.intents[name];
      return (
        field === null ||
        (field.value === field.literal.text && validExtractionLiteral(field.literal, text))
      );
    })
  );
}

/** Priority is a source phrase contained in exactly one usable action phrase. */
export function primaryNextStep(evidence: MailNextStepsEvidence): "task" | "event" | null {
  const primary = evidence.intents.primaryIntent;
  if (!usableDetail(primary)) return null;
  const matching = (["task", "event"] as const).filter((kind) => {
    const intent = evidence.intents[kind === "task" ? "taskIntent" : "eventIntent"];
    return (
      usableDetail(intent) &&
      primary.literal.start >= intent.literal.start &&
      primary.literal.end <= intent.literal.end
    );
  });
  return matching.length === 1 ? matching[0]! : null;
}
