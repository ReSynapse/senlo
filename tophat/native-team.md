# Native team and workspace journey

Target: dedicated `apps/mobile`, local Worker, Expo Go iOS simulator. This is a
manual device journey, separate from Chromium phone emulation and bundle checks.
Only disposable local accounts and captured email may be used. Do not use live
provider credentials, send third-party mail or grant access to real user data.

Status 2026-10-10: direct local iOS member/owner controls, invitation/cancellation,
roles/removal, workspace creation and draft isolation/recovery are observed in
`work/native/team/report.md` and STATUS.md. Invitation joining has separate evidence
in `tophat/native-invitation.md`. Held native failures, scrolling/keyboard/accessibility
and wider device/build checks remain open. Browser/shared-model checks do not prove
their native outcomes.

1. Fully reload the native runtime after model edits. Open Workspace → Team.
   Confirm the current workspace/member identity and owner role, and no self/owner
   role or removal controls. On an unverified account, Send invitation is disabled.
2. Request a verification link, follow the captured local callback and refresh
   verification. Correct an invalid invitation address, choose Member/Admin and
   send. Confirm the sheet stays open, the field clears and one pending invitation
   appears. Delivery is captured locally.
3. Cancel an invitation: inspect its address and effect, choose Keep unchanged,
   then confirm cancellation. Confirm only that invitation disappears.
4. Join using the native invitation journey with a second disposable account;
   keep installed-release routing evidence separate. Refresh Team;
   change that member to Admin and back. Keep removal unchanged, then confirm it.
   Check the removed account no longer accesses shared mail/calendar server-side.
5. Create a workspace from Workspace with an invalid short name then a valid name.
   Confirm activation, distinct mailbox and role. Return to the original workspace
   and recover an unfinished draft only there. No previous workspace content may
   appear while activation or its follow-up read is unresolved.
6. Exercise a labeled failed team refresh and retry, and a failed switch followed
   by Retry workspace. Confirm actual server context; never treat a fixture as a
   provider result. Confirm the creation receipt survives activation failure.
7. Repeat light/dark, long member lists, soft keyboard, touch scrolling, VoiceOver,
   large text and Android Back. Save reviewable screenshots and a report under
   `work/native/team/`; record exact observed outcomes and remaining gaps.

Record only the native outcomes observed; remaining steps are unfinished. Native
component/model changes may need a full runtime reload: Fast Refresh can retain a
disposed model instance even when secure draft recovery is intact.
