# Native account walkthrough

Use the dedicated `apps/mobile` package against a disposable local Worker with
captured email. This manual journey is separate from browser tophat and native
bundle checks. Keep credentials, cookies and complete callback URLs out of reports,
screenshots and source control. Record device/OS, app type, API origin and revision.
Reload the app's runtime after edits; Fast Refresh can retain disposed models.

1. Sign in to a disposable account. Open Account. Check its name, recovery email,
   verification status, MCP address and empty connection state. A development HTTP
   address must explain that ChatGPT needs hosted HTTPS.
2. From Workspace, request verification. Inspect the captured email privately,
   follow its Worker link and open its exact native callback. Confirm fresh server
   state and Account's verified label; a URL alone must not claim verification.
3. Use an authorized local OAuth fixture to issue a scoped grant through the real
   provider. Do not contact its callback host or include tokens in traces. Account
   must display client name and readable approved scopes. Refresh and scroll to
   Disconnect. Disconnect; verify the same access token returns 401 and refresh
   returns 400, and the client disappears from the native list.
4. Sign out without losing drafts. Forgot password must validate an invalid email,
   accept a corrected recovery email and show the same confirmation for unknown
   addresses. Inspect only the disposable captured outbox.
5. Follow the captured reset link into the app. Check secure New password input,
   empty-password validation, Save and Cancel. A reviewer completes new credential
   entry/submission where computer-use policy requires handoff. Record successful
   native submission as unverified until directly observed.
6. Open an invalid/missing-token callback. Save must be disabled and the error
   explain requesting another link. Request another link opens recovery directly.
   A valid callback arriving during recovery must replace it with a clean reset
   form and clear obsolete error/password state. Cancel clears the in-memory token.
7. Review light/dark, large text, soft-keyboard fit, accessibility focus, offline
   requests, process restart and account changes on supported device/release builds.
   Keep those gaps explicit when only Expo Go simulator evidence exists.

## Mandatory MFA

Use verified disposable accounts with locally required MFA. Separate factors
created through backend fixtures from factors completed in the installed UI.
Never capture a visible setup key, QR, code or recovery list in shared evidence.

1. Sign in with an existing password. The form stays mounted during submission;
   invalid credentials leave an inline error. An enrolled account reaches an
   empty authenticator challenge before any private application request.
2. Terminate and relaunch the installed app while restricted. The persisted
   session must still require its authenticator. Enter an existing factor's
   current code, then verify Inbox opens. Relaunch again and require a fresh
   server security check before restoring an assured session. Confirm the
   replacement session cookie is persisted before organization startup; verify 200
   followed by organization 401 is a failed session handoff, not acceptance.
   Also hold a fresh foreground session GET, background/foreground again while it
   is pending, and settle/abort it. Require one fresh security/membership
   reconciliation without Retry connection or private UI while gated. Repeat with
   a manual/protection read. Pending sign-in/sign-up/sign-out and OAuth must keep
   their own lifecycle and never be replayed. An ordinary network failure must
   retain manual retry without an automatic loop.
3. Use a different disposable enrolled account and an existing saved offline
   code. It must reach restricted replacement with no Inbox startup. An existing
   peer session must fail its next private request. A new password sign-in must
   also remain restricted; the old authenticator cannot end replacement.
4. For an unenrolled account, confirm fresh primary authentication, open setup
   and inspect manual-key/QR and saved-code acknowledgment privately. Finish stays
   disabled before acknowledgment. Open and cancel the native share sheet without
   sending to another app. Distinguish sheet presentation from actually saving a
   file. Check Home/background and cancellation without exposing setup material.
5. New credential entry and factor enrollment/replacement submission require
   reviewer handoff where computer-use policy requires it. Do not report those
   native commits as passed from backend setup, bundle tests or browser evidence.

Keep native SSO, physical/release devices, Android, soft-keyboard/accessibility
coverage and hosted acceptance separate. The
[sign-in lifetime record](../docs/runs/2026-10-24-native-signin-lifetime.md) owns
actual results and remaining gaps.

Current local evidence: [native report](../work/native/account/report.md),
[shared model tests](../test/core/account-models.test.ts) and
[Worker email tests](../test/worker/email-flows.test.ts). No staging or production
run, external mail, hosted connector, domain purchase or app-store submission is
established by this walkthrough.
