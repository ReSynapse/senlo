import type { LoginFlowModel } from "../../core/models/login-flow.ts";
import { withNext } from "./navigation.ts";

/** Preserve the provider-signed query when moving between authentication pages. */
export function authFlowLink(path: string, next: string, search = window.location.search) {
  return new URLSearchParams(search).has("client_id") ? path + search : withNext(path, next);
}
export function oauthQuery(search = window.location.search) {
  return new URLSearchParams(search).has("client_id") ? search.slice(1) : null;
}
/** Consume a context-checked outcome immediately; leaving the page disposes it. */
export function openLoginNavigation(model: LoginFlowModel, route: (path: string) => void) {
  const outcome = model.takeNavigation();
  if (!outcome) return;
  if (outcome.kind === "external") window.location.assign(outcome.url);
  else route(outcome.url);
}
