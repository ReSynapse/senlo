/** Paths derive only from owned IDs; email content never supplies a navigation target. */
export function appPath(workspace: string, kind?: "mail" | "event", id?: string) {
  return `/app?workspace=${encodeURIComponent(workspace)}${kind && id ? `&${kind}=${encodeURIComponent(id)}` : ""}`;
}
export function mailResult<T extends { id: string }>(
  message: T,
  workspace: string,
  origin: string,
) {
  return { ...message, url: origin + appPath(workspace, "mail", message.id) };
}
export function eventResult<T extends { id: string }>(event: T, workspace: string, origin: string) {
  return { ...event, url: origin + appPath(workspace, "event", event.id) };
}
