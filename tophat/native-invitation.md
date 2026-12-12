# Native invitation journey

Target: dedicated `apps/mobile`, local Worker, Expo Go SDK 57 on the iPhone 17/iOS
26.5 simulator. Use disposable local accounts and captured email only. Credentials
and callback URLs stay in ignored `work/native/invitation/` files.

1. Fully reload the runtime after shared model edits. Workspace → Open an invitation
   accepts the canonical email link; foreign origins show correction without reading.
2. With an unverified recipient, confirm no invitation details/join controls appear.
   Send verification email, consume the captured local link, and Refresh verification.
   The reviewed invitation stays selected and now shows inviter, workspace and role.
3. Accept the reviewed disposable invitation. Confirm a final receipt and Open inbox;
   inspect the joined workspace and read its labeled sample mail/linked calendar.
4. Open a second invitation from a local Safari fixture through the Expo-generated
   URL. Confirm its distinct workspace, decline it, and verify the current workspace
   stays unchanged. Check real server membership/invitation status separately.
5. Test initial-link handling through a fresh bundle launch; keep Expo Go reload
   behavior distinct from installed release/cold-start evidence. Reopening a consumed
   invitation must offer a read retry, with no acceptance control.
6. Test signed-out sign-in/signup continuation, failed native read/refresh, replacement
   links, native touch/keyboard/VoiceOver/large text, Android and installed builds.
   Credential creation/reset submission follows the required user handoff.

Observed iOS outcomes and screenshots are in `work/native/invitation/report.md`.
Browser phone emulation and native bundling cannot prove device interaction.
Universal/app associations and hosted identities remain unconfigured.
