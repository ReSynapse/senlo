# Contributing to ReSynapse Mail

Use the local preview in the [README](README.md) with synthetic addresses and
messages. Keep real mail, screenshots of real inboxes, account identifiers and
credentials out of issues, commits and test fixtures.

Keep the shared models platform independent. Check mailbox ownership in the Worker.
Include a regression test for behavior changes and a generated migration for schema
changes. Explain any impact on existing mail, upgrades and recovery in the pull request.

```sh
npm run verify
npm run preview:check
```

Verification includes a Docker build. To run every test use `npm run verify -- --all`.
For a browser check, keep `npm run preview` running in another terminal and run

```sh
npm run tophat:install
npm run tophat -- factory-preview --base-url http://127.0.0.1:5173
```

Review the report under `work/tophat` before sharing any evidence.
Use [private reporting](SECURITY.md) for security issues. Submit only changes
you can contribute under [AGPL-3.0-only](LICENSE).
