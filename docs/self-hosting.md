# Host one mailbox on Cloudflare

Clone this repository or download the source archive. A fresh copy has identical `product.json`
and `product.example.json` files. An operator checkout with an existing
installation refuses the interactive setup. The owner keeps sole access.
Production signup remains closed.

## Before you start

- Use the pinned Node version, npm, Docker, and a Cloudflare account with
  [Workers Paid](https://developers.cloudflare.com/workers/platform/pricing/),
  R2 enabled, and an active domain. Containers and sending to arbitrary
  recipients require the paid plan. Set cost alerts for usage above allowances.
- Choose an unused web hostname such as `mail.example.org`. Deploying attaches
  this hostname to the Worker. Check existing DNS records first.
- Keep an address on the domain receiving mail through its current provider or
  an existing forwarding rule. The owner must receive a verification link there.
  Keep access to the Cloudflare dashboard and your backups independent of this address.
- Set up a [sending domain](https://developers.cloudflare.com/email-service/)
  for account email. A separate verified sender domain works before mail cutover.
  Cloudflare describes sending as transactional. Confirm your intended use and
  [sending limits](https://developers.cloudflare.com/email-service/platform/limits/)
  before relying on it for personal correspondence.
- Create a Turnstile widget for the web hostname. Keep its secret separate from
  its public site key. Choose an unused resource prefix, such as `mailbox`.
  Check the rate-limit namespace IDs in `cloudflare.config.ts` are free in the account.

## Create the installation

```sh
npm ci
npm run cf -- auth login
npm run cf -- auth whoami
npm run setup
```

Use a profile scoped to one account. Supply the prefix, mail domain, owner
address, web hostname, account sender, account ID and Turnstile **site key**.
Leave the gateway empty to keep Workers AI off. If you opt in, create that
gateway first and turn off logs, Logpush, caching and guardrails. Classification
can send message content to Workers AI.

The last prompt accepts the UUID of an existing empty database or an explicit
creation command. Typing `create mailbox-production` for the default prefix
creates these resources in the confirmed account. If using a UUID, provision
the same resources yourself. Replace `mailbox` consistently for another prefix.

| Resource | Name |
| --- | --- |
| D1 and the Worker deployed later | `mailbox-production` |
| Private R2 buckets | `mailbox-attachments-production`, `mailbox-erasure-journal-production` |
| Job queue and dead-letter queue | `mailbox-mail-jobs-production`, `mailbox-mail-jobs-dlq-production` |

If creation stops, inspect the account before retrying. Keep existing resources,
finish missing ones in the dashboard and use the D1 UUID. The tool never deletes
resources. In R2, set a **42-day object expiration** for the entire erasure
journal bucket only. Keep both buckets private.

Setup writes the installation settings to `product.json`, a target binding
and four independent keys under `.self-host/`. Add the two missing values to
`.self-host/secrets.json` with a private editor.

- `TURNSTILE_SECRET_KEY` belongs to the widget above.
- `CF_REGISTRAR_TOKEN` is the domain integration token. Restrict it to the
  intended account and zone. For a manually configured domain, use Zone Read,
  DNS Read, Email Routing Rules Write and Email Sending Read. Configure sending,
  routing DNS and authentication records yourself. Buying domains is disabled.

Keep the file owner-readable only (mode 0600). Back up `product.json` and
the entire `.self-host` directory privately off the machine. Keep local changes
to `product.json` out of public commits. Losing the object key can make stored
files unreadable. Re-running setup will not recover keys.

## Deploy and verify

```sh
npm run deploy
npm run verify
npm run deploy -- --apply
```

The first command displays a local plan. Apply checks the account, database
name, UUID and local binding, applies migrations, binds a pristine database to
its security generation, deploys the Worker and checks `/healthz`. A retry
uses the same generation. Stop on a mismatch. Do not regenerate the keys or
replace the database. A Worker rollback does not undo migrations.

1. Visit `https://<web-host>/sign-up?owner=1`. Use the exact configured owner
   address. Complete Turnstile and open the verification link in the existing inbox.
   The owner link shows a form. The Worker determines who may register.
2. Sign in, enroll a second factor, and save recovery codes offline. In Domains,
   add the mail domain, publish the displayed `_senlo` TXT record and verify it.
3. Enable Email Sending for the mail domain and verify the required DNS records.
   Confirm a message reaches an external test inbox. Before changing MX, save
   existing DNS values and test your fallback route.
4. When ready, enable Cloudflare Email Routing and direct the catch-all rule
   to the deployed Worker. Review activation in Domains. Routing changes affect
   every address on that domain. Check each required alias, an inbound message,
   an attachment and a reply. Restore the previous routing if delivery fails.

## Operate and upgrade

Monitor Worker errors and the dead-letter queue. Keep independent, tested
backups of D1, both private buckets and the original installation keys. D1
Time Travel alone cannot restore the stored files. Rehearse recovery away
from live DNS before putting important mail here.

For an upgrade, start from a clean copy of the new version. Compare the example
configuration, copy the existing private settings and keys, review migrations
and back up first. Run the deployment plan, verification and apply again.
Never run first-time setup over an existing installation. Distribute source
under the [license](../LICENSE) and keep deployment secrets private.
