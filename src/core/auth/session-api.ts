import type { ApiClientOptions } from "../api/client.ts";
import type { SessionModel } from "../models/session.ts";

/** Bind unauthorized responses to the authentication context that sent them. */
export function sessionApiOptions(
  session: SessionModel,
): Pick<ApiClientOptions, "unauthorizedContext" | "onUnauthorized"> {
  return {
    unauthorizedContext: () => session.revision.peek(),
    onUnauthorized(context) {
      if (context === session.revision.peek() && !session.pending.peek()) session.expire();
    },
  };
}
