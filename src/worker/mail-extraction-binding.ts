import { aiRunOptions } from "./ai-gateway.ts";
import type { AppBindings } from "./env.ts";
import type { MailExtractionProviderPort } from "./mail-extraction-provider.ts";
import { assertLiveService } from "./recovery-mode.ts";

/** No hosted fallback or simulation. Tests inject a separate captured port. */
export function mailExtractionProvider(env: AppBindings): MailExtractionProviderPort | null {
  const ai = env.AI;
  if (!ai) return null;
  return {
    async run(model, request) {
      assertLiveService(env);
      return ai.run(model, request, aiRunOptions(env));
    },
  };
}
