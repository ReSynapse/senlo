# Native mailbox walkthrough

This is a manual native journey, separate from Chromium/browser tophat. Run
against a disposable local development Worker with captured email. It does not
send external mail, purchase domains or approve agent grants. Name accounts and
workspaces uniquely under `example.test`; keep credentials and verification
links out of screenshots, report text and source control.

## Target and preparation

Install/start `apps/mobile` as described in its README. Record OS/device, Expo
Go or development/release build, API origin and revision in an ignored report
under `work/native/<run>/`. Use native accessibility labels for controls.
Restart after model factory edits so Fast Refresh does not retain a disposed
instance. Observe Metro errors separately from Worker structured errors.

## Journey

1. Submit invalid signup fields and check correction text. Create an account
   using a disposable recovery address. Verify its default `@senlo.me` mailbox
   and empty inbox. Decline saving disposable credentials in system Passwords.
2. Explore sample messages; verify Demo labels and read a conversation.
   Reply must prepare recipient, subject and source without sending. Enter
   unsaved text. Terminate/reopen the app. Resume draft must recover every field
   for the original account/workspace. Save and find the same text in Drafts.
3. Verify the recovery email using the local captured link. Refresh the native
   account (or reopen), edit the saved draft, and Capture send. Inspect the
   captured development outbox and Sent; no external delivery is established.
4. Create a linked event from the conversation. Submit an invalid timezone:
   correction and Save must remain visible. Correct it and inspect date/time
   pickers. Save; find the event in both linked reader and agenda. Open its
   conversation from the agenda and edit its title while preserving the link.
5. Rename/color a category and confirm assigned conversations remain findable.
   Check color selection and the Clear category filter action. Create another
   category, inspect removal confirmation, cancel it. Confirm destructive
   operations only under the applicable local test authorization.
6. Enter a partial composition with no recipient/subject. Close it. Switch to
   another owned workspace: previous mail, labels and recovery must be absent.
   Return: only the original recovery returns. Refresh workspaces without
   losing the current context. Sign out: choose Save draft and sign out.
7. Sign in to a second disposable account in the same app instance. It must see
   its own workspace choices and no original mail/recovery. Sign out and sign
   back into the first account. Its partial draft remains on the server and
   device recovery cleared at explicit sign-out.
8. Review reader/editors in light/dark. Check native soft keyboard, large text,
   screen-reader focus, reduced transparency, Android Back, actual picker value
   changes, failed/offline writes and process restart on supported physical
   devices/development builds. Record missing coverage explicitly.

## Share and foreground lifetime

Use a synthetic message with known attachment and original EML digests. Observe
native execution separately from the shared-model/browser checks.

1. Open Save or share for the attachment. While the native sheet is open, record
   that its app-owned staged file still exists. Background/foreground and hold
   the actual local security refresh. Private UI must remain gated; no new
   private file request or stale share may begin.
2. Finish saving into Files, then independently compare bytes. Repeat by
   cancelling the native sheet and with original EML. Only after the share promise
   settles may that operation's temporary directory disappear. A cancelled sheet
   is not evidence that a file was saved.
3. Cancel/change context before sharing begins during a held download or sharing
   availability check. No sheet may open afterward, and the late staged file must
   be cleaned. Complete a prior held operation after a new-context operation
   starts; the prior completion must not clear the new busy state or file.
4. Record reader/editor retention separately. Current foreground security refresh
   can unmount the mailbox and discard an unsaved local-event form. The temporary
   file correction does not establish navigation/editor preservation, installed
   sign-in/SecureStore acceptance or hosted behavior.

## Interrupted local event saves

Use a disposable account and a held local creation response. Confirm submitted
fields are frozen. Background/foreground and cold-relaunch; after fresh security
and membership checks, Event saves must recover by reads only. Check a known
accepted event without another creation. For a known missing receipt, Retry same
save must use the original ID/details. Cancel an uncertain save, then deliver the
held original transport: one created receipt or a cancellation tombstone wins;
never duplicate or resurrect an event. Compare actual saved IDs and source links.
Record native SecureStore persistence separately from browser/model tests.

## Evidence

Save screenshots and accessibility outcomes per step in the ignored report.
Distinguish observed success from untested instructions above. Browser tophat
still runs separately for shared-code regression checks; a green bundle or
phone browser run cannot prove native execution. Record native dependency audit
findings and release gaps in STATUS.md. Never claim staging or production
success from this local walkthrough.
