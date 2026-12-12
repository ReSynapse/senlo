# Native domain walkthrough

Use `apps/mobile` against a disposable local Worker. Record device/OS, Expo type,
API origin, revision, screenshots and observed outcomes in `work/native/<run>/`.
Reload after edits. Keep credentials, cookies, registrant data and checkout URLs
out of reports/source control. Domain purchases and live setup require separately
recorded authorization and isolated sandbox configuration.

1. Sign in to a disposable account with two owned workspaces. Workspace → Domains
   & addresses shows the current workspace, included default domain, Refresh,
   empty custom-domain state and labeled connection/search fields.
2. Submit an invalid domain. Correct it and connect a unique `example.test` name.
   The field resets only after confirmed creation; show its pending state and
   selectable TXT proof. Refresh/reopen must show the durable domain.
3. With provider configuration absent, Verify/Setup/Check availability remain
   disabled and the explanation describes the missing service. With a configured
   sandbox provider, verify DNS, review nameserver change instructions, run setup
   and create an address. Confirm it appears in the shared compose sender list.
4. Re-submit a connected domain: keep input and display the owned server error.
   Exercise failed/offline loads and writes; retry without losing a confirmed
   result. Switch workspace and account, including while a request is pending:
   previous records, quotes, capability flags and registrant fields must clear.
5. In a configured sandbox, check an unavailable and available domain, review
   first-year/renewal estimates and correct registrant validation. Read the
   agreement and leave acceptance/payment to a reviewer where confirmation policy
   requires it. Return/cancel the payment browser; refresh verified order state.
   Check pending registration, ambiguous outcomes and refund-required copy.
6. Check long-form touch scrolling, fixed Close, soft keyboard, large text,
   screen-reader focus, dark mode and Android Back on supported device/release
   builds. A bounded layout or a bundle pass is not direct native gesture evidence.

Current local report: [work/native/domains/report.md](../work/native/domains/report.md).
Browser regression journey: `domain-management`; shared boundaries:
`test/core/domains.test.ts`. Preserve unobserved steps as open verification.
