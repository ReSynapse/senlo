import { usePublicHead } from "../../lib/head.ts";
import { Bullets, Contact, LegalPage, legalIdentity, PRODUCT, Section } from "./LegalPage.tsx";

export function AcceptableUse() {
  usePublicHead("/acceptable-use");
  return (
    <LegalPage
      title="Acceptable Use Policy"
      summary={`Rules for using ${PRODUCT} so mail from every customer keeps being delivered and trusted.`}
    >
      <Section title="Do not use the service to">
        <Bullets
          items={[
            "Send spam: bulk or commercial mail to people who did not ask for it, or purchased and scraped lists.",
            "Phish, impersonate people or organizations, or forge senders.",
            "Send malware or links to it.",
            "Harass, threaten or abuse anyone.",
            "Share illegal content, including child sexual abuse material, or infringe others’ rights.",
            "Get around limits, for example with extra accounts to send more mail.",
            "Probe, overload or break into the service or other people’s accounts.",
            "Let an agent send or act without your review where the service requires it.",
          ]}
        />
      </Section>

      <Section title="Sending limits">
        <p>
          Workspaces with an address on a shared service domain can send at most 50 messages in any
          24 hours, with up to 10 recipients each. Higher volumes need a different service.
        </p>
      </Section>

      <Section title="What happens when the policy is broken">
        <p>
          Depending on the risk, we may hold or refuse messages, pause sending, suspend an account
          or workspace, or close it. We report illegal content to the authorities where the law
          requires it.
        </p>
      </Section>

      <Section title="Report abuse">
        <p>
          Email <Contact subject="Abuse report" />
          {legalIdentity.contactEmail ? " with the subject “Abuse report”" : ""}. Include:
        </p>
        <Bullets
          items={[
            `The ${PRODUCT} address involved.`,
            "The full message headers, or the message attached as a file.",
            "When it happened and what went wrong.",
          ]}
        />
        <p>Never send passwords or recovery codes. We will not ask for them.</p>
      </Section>
    </LegalPage>
  );
}
