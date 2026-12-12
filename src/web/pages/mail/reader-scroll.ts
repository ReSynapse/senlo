const GAP = 16;

/**
 * Scrolls the open message into the reader's view: its text (plain or HTML), quoted-text
 * toggle, preserved original and attachments together when they fit, otherwise the start
 * of the message.
 * A message after earlier ones starts at the message before it, so you see what it
 * answers; one without history starts at the subject.
 * The reply composer sits below the scroll area, so aligning only the text's
 * bottom edge would leave the files that follow it just out of view.
 */
export function revealMessage(waited = false) {
  requestAnimationFrame(() => {
    const area = document.querySelector<HTMLElement>(".conversation-scroll-area");
    const body = area?.querySelector<HTMLElement>(
      ".message-article > :is(.email-body, .email-frame)",
    );
    if (!area || !body) return;
    // HTML mail has no height until its frame loads: place the message once it has one,
    // unless you scrolled in the meantime.
    if (!waited && body.offsetHeight < 2) {
      const from = area.scrollTop;
      const sized = new ResizeObserver(() => {
        if (body.offsetHeight < 2) return;
        stop();
        if (area.scrollTop === from) revealMessage(true);
      });
      const timer = setTimeout(() => stop(), 5000);
      const stop = () => {
        sized.disconnect();
        clearTimeout(timer);
      };
      sized.observe(body);
      return;
    }
    const end =
      area.querySelector<HTMLElement>(".message-article > .mail-attachments") ??
      area.querySelector<HTMLElement>(".message-article > .quote-toggle") ??
      body;
    const view = area.getBoundingClientRect();
    // The reader toolbar is sticky inside the scroll area and covers its top.
    const toolbar = area.querySelector<HTMLElement>(".reader-toolbar")?.offsetHeight ?? 0;
    const [history, later] = area.querySelectorAll(".message-article > .conversation-history");
    const sender = area.querySelector(".message-article > .sender-detail");
    // The latest message starts at the one before it, whole, so it reads as its answer;
    // an earlier message opened on its own (a link, a search) starts at its sender line,
    // and so does every message on a phone, where the column has no room to spare.
    // The toolbar names the subject meanwhile.
    const narrow = area.clientWidth <= 760;
    const start = history?.childElementCount
      ? later?.childElementCount || narrow
        ? sender
        : (history.lastElementChild ?? sender)
      : area.querySelector(".message-article");
    // A row lands closer to the toolbar than rows sit to each other, so none peeks above it.
    const edge = view.top + toolbar + (history?.childElementCount ? 12 : GAP);
    const above = (start ?? body).getBoundingClientRect().top - edge;
    // How far it can scroll and still show the open message's first line.
    const limit =
      history?.childElementCount && sender ? sender.getBoundingClientRect().top - edge : above;
    const below = end.getBoundingClientRect().bottom - (view.bottom - GAP);
    // The message before it stays in view when all of it fits; the open message whole
    // matters more, and when even that does not fit, it starts at the message before.
    let delta = below > 0 ? (below <= Math.max(above, limit) ? below : above) : Math.min(above, 0);
    // Never leave an earlier message sliced under the toolbar: show the next one whole.
    // The area scrolls no further than its end.
    const room = area.scrollHeight - area.clientHeight - area.scrollTop;
    delta = Math.min(delta, room);
    for (const row of history?.children ?? []) {
      const box = row.getBoundingClientRect();
      if (box.top - delta < edge - 1 && box.bottom - delta > view.top + toolbar) {
        const past = box.bottom + 18 - edge;
        // Past it, unless that hides the message's first line; then back to show it whole.
        delta = past <= Math.min(Math.max(above, limit), room) ? past : box.top - edge;
      }
    }
    if (delta) area.scrollTop += delta;
  });
}
