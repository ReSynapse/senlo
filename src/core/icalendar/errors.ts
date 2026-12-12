/** Why an iCalendar value could not be read or expanded. Messages never quote
 * file content, so they are safe to show and to log as an error class. */
export type IcsErrorCode =
  | "too_large"
  | "too_many_lines"
  | "too_many_components"
  | "malformed"
  | "not_calendar"
  | "invalid_time"
  | "invalid_rule"
  | "unsupported_rule"
  | "unknown_zone";

export class IcsError extends Error {
  readonly code: IcsErrorCode;
  constructor(code: IcsErrorCode, message: string) {
    super(message);
    this.name = "IcsError";
    this.code = code;
  }
}
