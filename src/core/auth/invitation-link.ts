/** Accept only the configured product origin or exact native invitation route. */
export function validInvitationId(id: string): boolean {
  return /^[a-zA-Z0-9_-]{1,256}$/.test(id);
}

export function invitationLink(
  input: string,
  config: { origin: string; nativeBase: string },
): string | null {
  if (
    input.length > 4096 ||
    [...input].some((character) => {
      const code = character.charCodeAt(0);
      return code <= 32 || code === 127;
    })
  )
    return null;
  try {
    const url = new URL(input);
    if (url.username || url.password || url.hash || url.search) return null;
    const native = new URL(config.nativeBase),
      product = new URL(config.origin);
    let encoded: string;
    if (url.origin === product.origin && ["http:", "https:"].includes(url.protocol)) {
      if (!url.pathname.startsWith("/accept-invitation/")) return null;
      encoded = url.pathname.slice("/accept-invitation/".length);
    } else if (
      url.protocol === native.protocol &&
      url.host === native.host &&
      url.pathname.startsWith(native.pathname.replace(/\/$/, "") + "/")
    ) {
      encoded = url.pathname.slice(native.pathname.replace(/\/$/, "").length + 1);
    } else return null;
    const id = decodeURIComponent(encoded);
    return validInvitationId(id) ? id : null;
  } catch {
    return null;
  }
}
