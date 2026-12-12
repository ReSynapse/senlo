import type { ComponentChildren } from "preact";
import type { MailProvider } from "../../../core/models/mail-transfer.ts";

export const PROVIDERS: { id: MailProvider; label: string }[] = [
  { id: "gmail", label: "Gmail" },
  { id: "outlook", label: "Outlook" },
  { id: "apple", label: "Apple Mail" },
  { id: "proton", label: "Proton" },
  { id: "other", label: "Other" },
];
/** File picker filters per provider; folders are always accepted separately. */
export const PROVIDER_ACCEPT: Record<MailProvider, string> = {
  gmail: ".zip,.tgz,.gz,.mbox",
  outlook: ".eml,.zip",
  apple: ".mbox",
  proton: "",
  other: "",
};

function Out({ href, children }: { href: string; children: ComponentChildren }) {
  return (
    <a class="text-accent underline" href={href} target="_blank" rel="noreferrer">
      {children}
    </a>
  );
}
function Steps({ children }: { children: ComponentChildren }) {
  return <ol class="list-inside list-decimal space-y-1 text-sm text-muted">{children}</ol>;
}

/** Short, provider-specific export steps. Links open the provider's own page. */
export function ImportGuide({ provider }: { provider: MailProvider }) {
  switch (provider) {
    case "gmail":
      return (
        <Steps>
          <li>
            Open{" "}
            <Out href="https://takeout.google.com/settings/takeout/custom/gmail">
              Google Takeout
            </Out>{" "}
            with only Mail selected.
          </li>
          <li>Download every part Google emails you (.zip or .tgz).</li>
          <li>Choose all the parts here. Labels, read and starred state come along.</li>
        </Steps>
      );
    case "outlook":
      return (
        <Steps>
          <li>
            On a Mac or the web, save messages as .eml (drag them into a folder) and choose that
            folder.
          </li>
          <li>
            Outlook for Windows and{" "}
            <Out href="https://support.microsoft.com/en-US/Outlook/export-your-outlook-com-mailbox">
              Outlook.com
            </Out>{" "}
            export a .pst file. Convert it to MBOX with a free tool such as{" "}
            <Out href="https://www.five-ten-sg.com/libpst/">readpst</Out>, then choose Other.
          </li>
        </Steps>
      );
    case "apple":
      return (
        <Steps>
          <li>
            In Mail, select mailboxes, then{" "}
            <Out href="https://support.apple.com/guide/mail/import-or-export-mailboxes-mlhlp1030/mac">
              Mailbox → Export Mailbox
            </Out>
            .
          </li>
          <li>Choose the folder you exported to. Each .mbox becomes a folder here.</li>
          <li>iCloud Mail works the same way once it's in Apple Mail.</li>
        </Steps>
      );
    case "proton":
      return (
        <Steps>
          <li>
            Export with the{" "}
            <Out href="https://proton.me/support/proton-mail-export-tool">
              Proton Mail Export Tool
            </Out>
            .
          </li>
          <li>Choose the whole export folder, including labels.json.</li>
        </Steps>
      );
    case "other":
      return (
        <Steps>
          <li>Thunderbird: choose its Mail folder, or export with ImportExportTools NG.</li>
          <li>
            Yahoo, iCloud, Fastmail and others: add the account to Thunderbird or Apple Mail, then
            export from there. EML and ZIP files work too.
          </li>
        </Steps>
      );
  }
}
