import type { OutgoingEmail } from "./types.ts";

// Plain, inline-styled HTML that renders in every client. Every interpolated
// value is escaped: names and organization names are user input.

/** Subjects are headers: no control characters (CR/LF), bounded length. */
function subject(value: string): string {
  let clean = "";
  for (const char of value) {
    const code = char.charCodeAt(0);
    clean += code < 0x20 || code === 0x7f ? " " : char;
  }
  return clean.replace(/ {2,}/g, " ").trim().slice(0, 150);
}

/** Names typed by users: single line, bounded, so mail cannot carry a payload. */
function name(value: string): string {
  return subject(value).slice(0, 80);
}

function escape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function layout(
  product: string,
  heading: string,
  body: string,
  action: { label: string; url: string },
) {
  return `<!doctype html><html><body style="margin:0;padding:32px 16px;background:#f6f7f9;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#1d2330">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center">
<table role="presentation" width="100%" style="max-width:480px;background:#fff;border:1px solid #e3e6ea;border-radius:12px;padding:32px">
<tr><td style="font-size:14px;font-weight:600;color:#5b6474;padding-bottom:16px">${escape(product)}</td></tr>
<tr><td style="font-size:20px;font-weight:600;padding-bottom:12px">${escape(heading)}</td></tr>
<tr><td style="font-size:15px;line-height:1.5;padding-bottom:24px">${body}</td></tr>
<tr><td><a href="${escape(action.url)}" style="display:inline-block;background:#3b5bdb;color:#fff;text-decoration:none;font-weight:600;font-size:14px;padding:12px 20px;border-radius:8px">${escape(action.label)}</a></td></tr>
<tr><td style="font-size:12px;color:#5b6474;padding-top:24px">If the button does not work, open this link:<br><span style="word-break:break-all">${escape(action.url)}</span></td></tr>
</table></td></tr></table></body></html>`;
}

export function verifyEmail(product: string, to: string, url: string): OutgoingEmail {
  return {
    template: "verify-email",
    to,
    subject: subject(`Confirm your email for ${product}`),
    text: `Confirm your email address for ${product} by opening this link:\n\n${url}\n\nIf you did not create an account, ignore this email.`,
    html: layout(
      product,
      "Confirm your email",
      "Confirm this address to finish setting up your account. If you did not create an account, ignore this email.",
      {
        label: "Confirm email",
        url,
      },
    ),
  };
}

export function resetPassword(product: string, to: string, url: string): OutgoingEmail {
  return {
    template: "reset-password",
    to,
    subject: subject(`Reset your ${product} password`),
    text: `Someone asked to reset the password for this ${product} account. Open this link to choose a new one (it expires in 1 hour):\n\n${url}\n\nIf it was not you, ignore this email; your password stays the same.`,
    html: layout(
      product,
      "Reset your password",
      "Someone asked to reset the password for this account. The link expires in 1 hour. If it was not you, ignore this email; your password stays the same.",
      {
        label: "Choose a new password",
        url,
      },
    ),
  };
}

export function invitation(
  product: string,
  to: string,
  url: string,
  details: { organization: string; inviter: string; role: string },
): OutgoingEmail {
  details = {
    organization: name(details.organization),
    inviter: name(details.inviter),
    role: name(details.role),
  };
  return {
    template: "invitation",
    to,
    subject: subject(`${details.inviter} invited you to ${details.organization} on ${product}`),
    text: `${details.inviter} invited you to join ${details.organization} on ${product} as ${details.role}.\n\nAccept the invitation:\n\n${url}`,
    html: layout(
      product,
      `Join ${details.organization}`,
      `${escape(details.inviter)} invited you to join <strong>${escape(details.organization)}</strong> as ${escape(details.role)}.`,
      { label: "Accept invitation", url },
    ),
  };
}

/** A workspace gives someone an address on its domain (ADR 0190). */
export function addressGrant(
  product: string,
  to: string,
  url: string,
  details: { organization: string; inviter: string; address: string },
): OutgoingEmail {
  details = {
    organization: name(details.organization),
    inviter: name(details.inviter),
    address: name(details.address),
  };
  return {
    template: "address-grant",
    to,
    subject: subject(`${details.inviter} gave you ${details.address} on ${product}`),
    text: `${details.inviter} from ${details.organization} gave you the address ${details.address} on ${product}. Its mail is private to you.\n\nAccept the address:\n\n${url}`,
    html: layout(
      product,
      `Your address: ${details.address}`,
      `${escape(details.inviter)} from <strong>${escape(details.organization)}</strong> gave you <strong>${escape(details.address)}</strong>. Its mail is private to you.`,
      { label: "Accept address", url },
    ),
  };
}

/** A calendar reminder to the person's own account address (ADR 0239). */
export function eventReminder(
  product: string,
  to: string,
  details: { title: string; when: string; location: string; offset: string; url: string },
): OutgoingEmail {
  const title = name(details.title) || "Event",
    place = subject(details.location).slice(0, 200);
  const lines = [details.when, ...(place ? [place] : [])];
  return {
    template: "event-reminder",
    to,
    subject: subject(`Reminder: ${title}`),
    text: `${title}\n${lines.join("\n")}\n\nReminder set for: ${details.offset.toLowerCase()}.\n\nOpen the calendar:\n\n${details.url}\n\nTurn reminder email off under Reminders in the calendar.`,
    html: layout(
      product,
      title,
      `${lines.map(escape).join("<br>")}<br><br><span style="color:#5b6474">Reminder set for: ${escape(details.offset.toLowerCase())}. Turn reminder email off under Reminders in the calendar.</span>`,
      { label: "Open the calendar", url: details.url },
    ),
  };
}
