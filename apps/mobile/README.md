# ReSynapse Mail mobile

The dedicated ReSynapse Mail React Native app, built with Expo. It owns its package,
lockfile, native configuration and CI job. It imports `src/core` contracts and
models used by the web app and Worker.

The native app matches the web app (ADR 0245):
Mail, Calendar and Settings tabs over the same `src/core` models. Sign-up opens the
website (native requests cannot pass the human check); sign-in, recovery and
verification callbacks stay native. Web-only: keyboard shortcuts, Web Push,
provider imports and passkeys.
Unsaved compositions use secure device recovery per account/workspace; Save
stores a durable server draft. Sign-out offers Save or Discard before clearing
recovery. Local sending is explicitly captured, and sample mail is labeled.

Mail files use native document selection and an explicit system share sheet for
opaque attachment/original-EML exports. Partial drafts save before selection;
file work and unconfirmed receipts block Send. See
native files for lifecycle and the device walkthrough.

## Run it

1. Start the Worker from the repository root:

   ```sh
   npm run db:migrate
   npm run dev
   ```

2. Install and start the dedicated app:

   ```sh
   npm ci --prefix apps/mobile
   npm run mobile:dev
   ```

Expo's `i`/`a` commands open iOS/Android when their native tooling is installed.
To start Metro without the macOS automation launcher, use `npx expo start
--offline --port 8082` inside this package, then open `exp://127.0.0.1:8082`
in the simulator. Offline mode includes localhost mode; do not combine those flags.

`EXPO_PUBLIC_API_URL` defaults to `http://localhost:5173`. The iOS simulator
reaches the host's localhost. Android emulator needs `http://10.0.2.2:5173`;
a physical device needs a reachable host address. Use HTTPS hosted origins for
release configuration. Keep the `senlo://` scheme aligned with `product.json`; the scheme, slug and
application IDs keep their internal `senlo` names (changing them breaks callbacks
and installs). Icons come from `node apps/mobile/scripts/app-icons.mjs`.
Restart the app after changing shared model factories: development Fast Refresh
can retain a disposed model instance across an effect restart.

## Verify

```sh
npm run mobile:check
npm run verify
npm run tophat
```

The mobile check typechecks shared core, runs native MIME fidelity/integrity
tests and bundles iOS with exactly one
signals-core, one zod format, and no dependencies resolved from root
`node_modules`. Browser tophat checks web regression journeys; the native
walkthrough is [tophat/native-mailbox.md](../../tophat/native-mailbox.md).
Account callbacks/settings use [tophat/native-account.md](../../tophat/native-account.md).
Domains use [tophat/native-domains.md](../../tophat/native-domains.md).
Team/workspaces use [tophat/native-team.md](../../tophat/native-team.md), with local iOS
member/owner actions, creation and draft-isolation evidence; held-failure and wider
device/accessibility checks remain open.
Invitation joining uses [tophat/native-invitation.md](../../tophat/native-invitation.md),
with direct local iOS entry/verification/acceptance/handoff/decline evidence.
Current evidence and its limits are in [STATUS.md](../../STATUS.md).

Development builds can expose **Workspace → Mail import preview** with
`EXPO_PUBLIC_SOURCE_ARCHIVE_PREVIEW=1`. It reuses the shared source review and
same-journal import pipeline, with ranged native file reads, SQLite indexes,
scoped cache leases and durable request references. Selection requires fresh
account/workspace checks, review and explicit approval. The control is off by
default. Behavior distinguishes
implemented adapters from device acceptance. The local iOS simulator has completed
a four-message import, lost-create relaunch/reselection/resume and byte-exact EML
saving; this does not establish physical-device or complete migration acceptance.
The local native module adds bounded borrowed Proton directory access in an
installed development build; Expo Go keeps the separate MBOX path. The
installed iOS run verifies
local Files selection/cancellation/background handling, repeated picks, folder
mapping, same-journal relaunch recovery and byte-exact native exports. It records
the actual fixture, import/rejection results and limitations. Broader/nonseekable
providers, missing original metadata, Android compilation/device acceptance,
physical/release builds, real corpora, custom-folder/category mappings, paired
portable workflows and migration throughput remain required.
Directory behavior defines that boundary.

### Installed directory development app

Generated platform projects stay ignored; local application IDs are
`dev.resynapse.senlo`, with the existing callback scheme. With this package's
pinned dependencies installed, generate the iOS project and install its local
pods from the repository root:

```sh
cd apps/mobile
npx expo prebuild --platform ios --no-install
cd ios
pod install
cd ../../..
```

Build the simulator app with normal local ad-hoc signing enabled:

```sh
xcodebuild -workspace apps/mobile/ios/ReSynapseMail.xcworkspace -scheme ReSynapseMail \
  -configuration Debug -sdk iphonesimulator \
  -destination 'generic/platform=iOS Simulator' \
  -derivedDataPath work/native-proton-ios \
  CODE_SIGNING_ALLOWED=YES CODE_SIGN_IDENTITY=- CODE_SIGNING_REQUIRED=NO build
```

Do not use `CODE_SIGNING_ALLOWED=NO`: the resulting app can lack the simulator
application-identifier entitlement required by SecureStore. Session initialization
then fails before an API request. Xcode's simulator ad-hoc signing supplies that
identity without a real signing team or hosted service setup. Keep SecureStore
and authentication unchanged; do not add an auth bypass or broad keychain sharing.
The run record distinguishes the initial unsigned failure from the signed result.

Install the resulting `work/native-proton-ios/Build/Products/Debug-iphonesimulator/ReSynapseMail.app`
in the intended simulator. This Debug app needs this project's Metro bundle:

```sh
cd apps/mobile
EXPO_PUBLIC_SOURCE_ARCHIVE_PREVIEW=1 \
  EXPO_PUBLIC_API_URL=http://127.0.0.1:5173 \
  npx expo start --dev-client --offline --port 8082
```

Set the API origin to the actual local Worker/proxy listener; it is independent
of Metro's port. Load this project in the installed development client, rather
than Expo Go or an old remembered bundle, and sign in to a verified owner/admin
workspace. The preview flag is supplied by Metro and is off by default. For
Android, `npm run android --prefix apps/mobile` requires the platform tooling;
that module's actual build/provider journey remains unverified.

## Files

| File                       | Purpose                                                               |
| -------------------------- | --------------------------------------------------------------------- |
| `App.tsx`                  | Session/workspace gate, safe areas and foreground account refresh     |
| `src/services.ts`          | Expo cookies, session, organization and API adapters                  |
| `src/AuthScreen.tsx`       | Native sign-in/up using shared validation and cancellation            |
| `src/RecoveryScreen.tsx`   | Shared password recovery, secure reset and direct link renewal        |
| `src/DomainsSheet.tsx`     | Owned domains, DNS/setup, custom addresses, quotes and registration   |
| `src/TeamSheet.tsx`        | Verified invitations, member roles and confirmed removal/cancellation |
| `src/InvitationScreen.tsx` | Exact email-link entry, verified review, join/decline and recovery    |
| `src/AccountSheet.tsx`     | Recovery identity, MCP setup address, scoped connections/revocation   |
| `src/MailboxScreen.tsx`    | Inbox, reader, agenda, workspace and sign-out views                   |
| `src/editors.tsx`          | Composition, categories and timezone-aware event editors              |
| `src/draft-recovery.ts`    | Chunked SecureStore adapter for unsaved compositions                  |
| `src/styles.ts`            | Semantic light/dark Garden palette and category colors                |
| `scripts/check-bundle.mjs` | Dedicated package bundle invariants                                   |

Native configured domain setup/address/payment and native held-failure/accessibility journeys, SSO screens,
canonical deep links, error reporting and app-store release configuration
remain unfinished. Successful native password entry/submission still needs direct
device evidence; shared models, Worker resets and browser submission are tested.
iOS simulator evidence does not establish Android,
physical-device, soft-keyboard or release-build readiness. Current native
dependency audit advisories remain a release prerequisite; do not force the
reported Expo downgrade to evade the audit.

The same development entry now requires an explicit standard/custom workflow
choice before source recovery mounts. **Custom folders and categories** renders
the shared mapped-import journey, using durable Documents mapping/publication
storage and a separate custom source-request recovery namespace. Original-file
retention, declaration retention, verification and publication remain separate
explicit actions. Saved publication recovery/abandonment can run without files;
resuming needs the same originals and renewed approval. Standard execution refuses
a durable mapped request for the same source. These controls stay off by default;
installed custom-mapping, Android and real-corpus acceptance remain unproven.
Native mapping behavior owns the workflow.
