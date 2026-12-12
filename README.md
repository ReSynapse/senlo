# ReSynapse Mail

Email and calendars for one person on their own domain. Read conversations, send
from aliases, filter incoming mail and turn a message into a calendar event.
The web app runs on Cloudflare Workers. An Expo client shares its TypeScript models.

![The local inbox with sample messages and a linked calendar event](docs/sample-mail.png)

## Try it locally

Use Node.js 22.22.3 (see `.node-version`) and npm.

```sh
git clone https://github.com/ReSynapse/senlo.git
cd senlo
npm ci
npm run preview
```

Open [the local mailbox](http://127.0.0.1:5173), create an account with a test
address and choose **Explore sample mail**. Find verification links and outgoing
messages in the [captured outbox](http://127.0.0.1:5173/dev/mailbox).
Mail stays on your machine. No Cloudflare login, Docker or domain is needed.

Preview creates a local database and keys under `.cloudflare/factory-preview`.
Restarting keeps your data. External OAuth client discovery and Turnstile are
disabled in preview.

## Host your mailbox

Follow the [Cloudflare setup guide](docs/self-hosting.md). You need Workers Paid,
Docker, a Cloudflare-managed domain and a working owner address. Start with a
spare domain. Verify the new account before moving any incoming mail.

The self-hosting package includes an interactive setup command and a deployment
plan. Public signup, domain sales, billing and AI are off by default. Hosted
mail requires separate sender and routing setup. Check Cloudflare's sending
policy and quotas before depending on it for everyday correspondence.

## Develop

- [Contribution guide](CONTRIBUTING.md) and [private reporting](SECURITY.md)
- `src/core` contains shared contracts, models and the API client.
- `src/worker` serves the API, handles mail, and runs queues and scheduled jobs.
- `src/web` contains the Preact client. `apps/mobile` contains the Expo client.
- `drizzle` contains the ordered D1 migrations. `tophat` holds browser journeys.

## License

ReSynapse Mail is licensed under the [GNU Affero General Public License, version 3 only](LICENSE)
(`AGPL-3.0-only`). Separately licensed components retain their own terms,
including the [bundled fonts](src/web/fonts) and the [native archive module](apps/mobile/modules/senlo-archive-directory/package.json).
