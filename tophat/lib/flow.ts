import type { Page } from "@playwright/test";

export interface FlowContext {
  page: Page;
  baseUrl: string;
  /**
   * Runs one user-visible step. After it finishes (or fails) the runner saves
   * a screenshot and an accessibility snapshot, so name steps after what a
   * reviewer should see: "inbox shows the new message".
   */
  step(name: string, action: () => Promise<void>): Promise<void>;
  /** A unique, obviously fake address so flows never collide or email anyone real. */
  uniqueEmail(label?: string): string;
  /** Free-form observations that belong in the report, e.g. a timing or count. */
  note(text: string): void;
  /**
   * The newest email to an address from the dev mailbox (local `cf dev` only),
   * waiting up to 10 s because auth mail is sent in the background. `link` is
   * the first URL in the text, ready for `page.goto`. Set `requireLink: false`
   * for ordinary mail; `link` is then empty when the message has no URL.
   */
  mailbox(
    to: string,
    template?: string,
    options?: { requireLink?: boolean },
  ): Promise<{ subject: string; text: string; link: string }>;
}

export interface Flow {
  /** kebab-case, used on the command line: `npm run tophat -- mail-actions`. */
  name: string;
  /** One sentence: the journey and the outcome a reviewer should confirm. */
  description: string;
  /**
   * Console errors and failed requests are problems by default. Patterns here
   * mark ones the flow expects, such as the 401 a sign-in attempt with a wrong
   * password produces. Console patterns match "<message> (<source url>)"; keep
   * them specific to the URL so unrelated failures still surface.
   */
  expected?: { console?: RegExp[]; responses?: { status: number; path: RegExp }[] };
  /** Local service readiness before launching Chromium; never runs on hosted targets. */
  prepareLocal?(baseUrl: string, local: { localStateDir: string }): Promise<void>;
  /** Secret-bearing ceremonies opt out; all other journeys keep full tracing. */
  trace?: false;
  run(context: FlowContext): Promise<void>;
}

export function defineFlow(flow: Flow): Flow {
  return flow;
}

/**
 * The token Cloudflare's Turnstile test site key issues. Local development's
 * always-pass test secret accepts it, so API setup can create accounts without
 * the widget (ADR 0155). Hosted Turnstile rejects it.
 */
export const LOCAL_TURNSTILE_TOKEN = { "x-captcha-response": "XXXX.DUMMY.TOKEN.XXXX" };
