# AI Personal Assistant (Sent Example)

An assistant with its own phone number. Each person who signs up gets a number they can text or call. It keeps their calendar and reminders, looks things up, and asks before it contacts anyone else. Built with [Sent Agents](https://docs.sent.dm), Next.js App Router and Postgres.

[**Try the live demo**](https://ai-personal-assistant-sent.vercel.app) · no account or phone needed

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fsentdm%2Fai-personal-assistant&project-name=ai-personal-assistant&repository-name=ai-personal-assistant&env=BETTER_AUTH_SECRET%2CCREDENTIAL_ENCRYPTION_KEY%2CCRON_SECRET&envDescription=Three%20different%20random%20secrets.%20Make%20each%20one%20with%3A%20openssl%20rand%20-base64%2032&envLink=https%3A%2F%2Fgithub.com%2Fsentdm%2Fai-personal-assistant%23deploy-your-own&stores=%5B%7B%22type%22%3A%22integration%22%2C%22integrationSlug%22%3A%22neon%22%2C%22productSlug%22%3A%22neon%22%2C%22protocol%22%3A%22storage%22%7D%5D&demo-title=AI%20Personal%20Assistant&demo-description=Text%20it%20or%20call%20it.%20It%20keeps%20your%20calendar%20and%20reminders%2C%20looks%20things%20up%2C%20and%20asks%20you%20before%20it%20contacts%20anyone%20else.&demo-url=https%3A%2F%2Fai-personal-assistant-sent.vercel.app&demo-image=https%3A%2F%2Fraw.githubusercontent.com%2Fsentdm%2Fai-personal-assistant%2Fmain%2Fsrc%2Fapp%2Fopengraph-image.png)

[![CI](https://github.com/sentdm/ai-personal-assistant/actions/workflows/ci.yml/badge.svg)](https://github.com/sentdm/ai-personal-assistant/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js 22+](https://img.shields.io/badge/Node.js-22%2B-339933.svg)](https://nodejs.org/)

[![The demo: Maya asks to move dinner to 8 and invite Alex, and the assistant asks for a code before it sends the invite](./assets/hero.png)](https://ai-personal-assistant-sent.vercel.app)

<details>
<summary><b>More screenshots:</b> a phone call, a stranger's text, the home page</summary>

|                                                                                                      |                                                                                 |
| ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| ![On a call, the assistant asks Maya to text a code before it opens her calendar](./assets/call.png) | ![A stranger asks what Maya is doing and learns nothing](./assets/stranger.png) |

![The home page, with a sample conversation and links to the demo](./assets/home.png)

</details>

**Try Sent in 2 min:** [Dashboard Playground](https://app.sent.dm) · **Docs:** [docs.sent.dm](https://docs.sent.dm)

## Why this example

An assistant that can read your calendar and send email needs more than a prompt. Sent tells a tool which agent called it, never which person. Caller ID can be faked, a stranger can text the number, and a model can be talked into things. This example puts a check at each of those points, and you can run all of it on your own machine before you connect a real number.

## What you get

- **Texts and calls on one number.** Every agent answers both by default. On a call, its tools stay locked until the owner texts a code. [How calls work](#phone-calls).
- **One Sender Profile, number and agent per user.** Signup takes a ready-made profile from a pool and sets up an agent with that profile's own key. All profiles share your organization's brand, billing and approved 10DLC campaign. [Why it's built this way](./docs/one-profile-per-user.md).
- **Approval before anything leaves.** Emails, invites and cancellations wait for a texted code (`YES <code>`) or a tap on the signed-in `/approvals` page. The model can't approve its own request.
- **Separate data for each user.** Postgres Row-Level Security hides other users' rows, and each agent has its own tool token. A text from a stranger locks the tools for 5 minutes.
- **Verified webhooks.** The receiver checks Sent's v2 (Svix) signature over the raw bytes, refuses anything more than 5 minutes old, and stores each `webhook-id` once.
- **Agents that recover.** Sent pauses an agent at its `$10` monthly cap, and a job resumes it once Sent allows that. `STOP` and `START` are recorded against the owner's consent.
- **Upgrades in stages.** `npm run agents:upgrade` gives running agents a new goal, skills, model, tools or phone calls, a few agents first. It can roll back.
- **A demo without keys.** The website's demo runs the app's own policy and approval code on made-up data. `npm run demo` runs the whole app against a local stand-in for Sent.

## Deploy your own

The button above copies this repository to your GitHub account, adds a [Neon](https://vercel.com/marketplace/neon) Postgres database and asks for three secrets. Make a different one for each:

```bash
openssl rand -base64 32   # BETTER_AUTH_SECRET
openssl rand -base64 32   # CREDENTIAL_ENCRYPTION_KEY (keep a copy somewhere safe)
openssl rand -base64 32   # CRON_SECRET
```

Each production build then brings the database up to date and gives the app a login that Row-Level Security applies to. Previews leave the database alone. The demo and accounts work right away. Phone numbers need a Sent account: see [Going live](#going-live-fill-the-pool).

**On Vercel's Hobby plan,** cron jobs run once a day, so that is what [`vercel.json`](./vercel.json) asks for. Texts and approvals don't wait for it, but reminders, retries and new phone numbers do. Before real people use it, do one of these:

- On Pro, change the schedule to `* * * * *`.
- On Hobby, have another scheduler call the worker every minute:

  ```bash
  curl -H "Authorization: Bearer $CRON_SECRET" https://<your-app>/api/cron/worker
  ```

A worker that runs every minute also keeps the database awake all month, so check your Neon plan's compute hours. Vercel's Hobby plan is for personal, non-commercial use.

## Quick start

You need **Node.js 22.12+** and the **Postgres 16 or 17** programs. Tests and local runs start and remove their own database. If `initdb` isn't on your `PATH`, set `PG_BIN` to your Postgres `bin` directory.

```bash
git clone https://github.com/sentdm/ai-personal-assistant.git && cd ai-personal-assistant
npm install
npm run demo          # the real app and worker against a local stand-in for Sent, no keys
```

**What you should see:** seven green checks. They cover linking an owner, keeping two users' memories apart, an email that waits for approval, a locked-out stranger, a reminder that fires, a website signup that gets a number, and zero failed jobs.

**Check your setup:**

```bash
cp .env.example .env.local
npm run doctor        # settings, Node version and local Postgres
```

**Chat with it:** add `ANTHROPIC_API_KEY` to `.env.local`, so Claude can play the assistant. No Sent key is used.

```bash
npm run local                    # also prints the website's address
npm run chat -- --as maya        # in a second terminal
```

Use `--as sam` for a second user, or `--as stranger` to text Maya's assistant from an unknown number (`+14155550103`) and see it refuse.

## Phone calls

Signup turns calls on by itself, in a job of its own, so texts work while Sent sets up the line. Sent says that calls follow within about an hour. Our first live number took longer. The account page asks Sent, and offers a call button only once calls reach the agent.

Caller ID can be faked, and Sent doesn't tell a tool whether the request came from a call. So during a call:

1. Every tool is locked. The assistant reads out a code and asks the caller to text `YES <code>` to the same number.
2. The text has to come from the owner's phone. Saying the code doesn't count.
3. When the call ends, the code stops working. If the owner answers `NO`, the tools stay locked until the call is over.

A call from any other number never gets the tools, and they stay locked for texts too until that call ends. Calls end after 15 minutes, are billed by the minute and count toward the agent's `$10` monthly cap.

**What this doesn't cover:** Sent gives the model the recent conversation at the start of a call. Only the instructions in [`config/agent-v1/`](./config/agent-v1/) keep it from repeating that before the code arrives. And nobody has made a real call to this app yet. A live agent has had its phone line since 2026-12-30. The calls themselves are tested only against the local stand-in.

To take texts only, remove `voice` from `MODELS` in `src/lib/provisioning/agent-definition.ts` and the "Phone calls" section from `config/agent-v1/goal.md`.

## Local webhook setup

You only need this to connect a real Sent account. `npm run demo` and `npm run local` don't use it.

Sent refuses `localhost` and private addresses, so give your machine a public one:

1. Open a tunnel to port `3000`:

   ```bash
   ngrok http 3000
   # or: cloudflared tunnel --url http://localhost:3000
   ```

2. Set `APP_BASE_URL=https://<your-tunnel-host>` in `.env.local`. Setting up an agent then registers its webhook at `/api/webhooks/sent/<agentId>` and stores the signing secret encrypted. Sent shows that secret once.
3. To test a webhook you made in the [dashboard](https://app.sent.dm) (**Webhooks → Add Webhook**), put its signing secret in `SENT_DM_WEBHOOK_SECRET` and ask Sent for a signed test event. No message goes out:

   ```bash
   curl -X POST https://api.sent.dm/v3/webhooks/<YOUR_WEBHOOK_ID>/test \
     -H "x-api-key: $SENT_DM_API_KEY" \
     -H "Content-Type: application/json" \
     -d '{"event_type": "message.delivered"}'
   ```

## How this example uses Sent

All Sent API v3 calls and webhook checks live in [`src/lib/sent/`](./src/lib/sent/).

| Sent feature              | What this example does                                                                                                  | Code                                                      | Docs                                                                                  |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| API v3                    | One typed client. It sends `"sandbox": true` on messages by default and refuses live agent calls until you allow them   | `src/lib/sent/client.ts`, `schemas.ts`, `errors.ts`       | [API](https://docs.sent.dm/start) · [Playground](https://app.sent.dm)                 |
| Idempotency               | Every write needs a valid key. Nothing is retried blindly, and `CONFLICT_001` counts as "outcome unknown"               | `src/lib/sent/transport.ts`, `guard.ts`                   | [Idempotency](https://docs.sent.dm/reference/api/idempotency)                         |
| Webhooks v2 (Svix)        | Verifies raw bytes, several signatures at once during rotation, and a 5-minute window                                   | `src/lib/sent/webhooks.ts`, `webhook-handler.ts`          | [Webhook setup](https://docs.sent.dm/start/webhooks/getting-started)                  |
| Agent events              | Stores each event once, then settles approvals, locks out strangers, and records `STOP`, `START` and calls              | `src/lib/webhooks/agent-events.ts`                        | [Webhooks](https://docs.sent.dm/start/webhooks)                                       |
| Sender Profiles and 10DLC | Creates profiles that share your campaign, stores each key encrypted, and deletes a departed user's profile after a day | `scripts/phase4/`, `src/lib/provisioning/profile-pool.ts` | [Sender Profiles API](https://docs.sent.dm/start/advanced/sender-profiles-api)        |
| Agents                    | Creates one from your template, adds this repo's goal, skills and tools, and checks the `$10` cap before it goes live   | `src/lib/provisioning/provisioner.ts`                     | [Multi-tenant setups](https://docs.sent.dm/start/advanced/multi-tenant-architectures) |
| Phone calls               | Sends the number's calls to the user's agent, and locks the tools until the owner confirms the call                     | `src/lib/provisioning/voice.ts`, `src/lib/calls.ts`       | [API](https://docs.sent.dm/start)                                                     |
| Upkeep                    | Resumes an agent after a cap pause, reopens an ended conversation, and alerts you about any other agent that isn't live | `src/lib/agent-health.ts`, `owner-conversation.ts`        | [API](https://docs.sent.dm/start)                                                     |
| Agent versions            | Puts a release in one draft, reads it back, deploys it to a few agents first, and can roll back                         | `src/lib/provisioning/upgrades.ts`                        | [Upgrade guide](./scripts/phase4/README.md#upgrade-agents-that-already-run)           |

## Going live: fill the pool

Signup needs a Sender Profile that is ready to use. You create those ahead of time from your own machine, because it takes an organization API key with the `admin` role. That key can delete every profile, so never put it on the server.

1. Have one `ACTIVE` US 10DLC campaign registered on your **organization**, not on a Sender Profile.
2. Save an agent as a template with the organization's key, and set `SENT_AGENT_TEMPLATE_ID`.
3. Check, then create one profile and test it before you create more:

   ```bash
   npm run profiles:check                         # reads only
   npm run profiles:fill -- --count 1 --live      # orders one real phone number
   ```

4. On the server, set `SENT_AGENT_TEMPLATE_ID` and `SENT_LIVE_CALLS_ENABLED=true`, and run the worker [every minute](#deploy-your-own).

A number can take hours to arrive, and you don't have to wait for it. Each run of the worker (`/api/cron/worker`) checks up to 10 waiting profiles, each with its own key, and signup can use one as soon as its number works.

A campaign takes 49 numbers, counting one per profile plus any your organization holds. When the pool is empty, signup puts people on a waitlist. The full steps are in [`scripts/phase4/README.md`](./scripts/phase4/README.md).

### Change agents that already run

Signup reads `config/agent-v1/` once per agent. After you change it, deploy the server, then run this from the same commit. It also turns on phone calls for agents from before they existed:

```bash
npm run agents:upgrade -- --tag <new-tag>                     # counts, changes nothing
npm run agents:upgrade -- --tag <new-tag> --canary 2 --live   # the 2 oldest agents
npm run agents:upgrade -- --tag <new-tag> --all --live        # everyone else
```

We have run it live on one agent, on 2026-12-30. Rolling back has run only against the local stand-in. Start with `--canary 1` and text that agent before the rest.

**Upgrading from the number-pool version?** Delete every account with the old version first. The migration refuses to run while anyone is still on the shared profile.

## Sandbox mode and live Sent Agents

- **Messages are sandboxed by default.** With `SENT_SANDBOX_MODE=true`, `POST /v3/messages` carries the JSON boolean `"sandbox": true`. Sent checks the request and answers `202 QUEUED` without sending or charging. It doesn't look the template up, so a passing test doesn't prove that a template is approved.
- **Three endpoints ignore sandbox mode and always run live:** `DELETE /v3/webhooks/{id}`, `DELETE /v3/sender-profiles/{id}` and `POST /v3/channels/whatsapp`.
- **Agents have no sandbox.** `/v3/agents/*` answers `400` to `"sandbox": true`. The client refuses to call the real Sent until you set `SENT_LIVE_CALLS_ENABLED=true`.
- **A new Sent account can test at once** with sandbox mode and the Playground's six ready-made verification templates (500 sends a day). Live agents and your own messages need KYC and a verified US number first.

## Configuration

[`.env.example`](./.env.example) explains every variable. Create API keys at [app.sent.dm](https://app.sent.dm). All of them stay on the server, so never add a `NEXT_PUBLIC_` prefix.

| Variable                                             | Needed for                             | What it is                                                                                                |
| ---------------------------------------------------- | -------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `BETTER_AUTH_SECRET`, `CRON_SECRET`                  | Any deployment                         | Secrets for sign-in sessions and for `/api/cron/worker`                                                   |
| `CREDENTIAL_ENCRYPTION_KEY`                          | Any deployment                         | 32 bytes in base64. Encrypts stored keys. `CREDENTIAL_ENCRYPTION_KEY_ID` is its label, `v1` on Vercel     |
| `DATABASE_URL`, `DATABASE_MIGRATION_URL`             | Any deployment                         | Postgres 16+. The first must use a login that Row-Level Security applies to. Neon on Vercel fills in both |
| `APP_BASE_URL`                                       | Live agents                            | Public HTTPS address. On Vercel it defaults to the production domain                                      |
| `SENT_AGENT_TEMPLATE_ID`                             | Live signup                            | The template new agents start from. Signup answers `503` without it                                       |
| `SENT_LIVE_CALLS_ENABLED`                            | Live agents                            | `false` by default                                                                                        |
| `SENT_SANDBOX_MODE`                                  | No                                     | `true` by default                                                                                         |
| `SENT_ORG_API_KEY`, `SENT_CAMPAIGN_ID`               | Pool commands, **never on the server** | Your organization's `admin` key, and Sent's ID for the campaign                                           |
| `SENT_DM_API_KEY`, `SENT_PROFILE_ID`                 | `doctor` and live test scripts         | A test Sender Profile and its key. The app itself uses each user's own key                                |
| `SENT_DM_WEBHOOK_SECRET`                             | No                                     | For testing a webhook you made in the dashboard                                                           |
| `SENT_PROTECTED_AGENT_IDS`, `SENT_PROTECTED_NUMBERS` | No                                     | Agents and numbers on your account that this code must never touch                                        |
| `COMPOSIO_*`, `GOOGLE_*`, `EXA_API_KEY`              | No                                     | Calendar, email and web search. Tools that need a missing one are hidden                                  |
| `ANTHROPIC_API_KEY`                                  | `npm run local`                        | Lets Claude play the assistant on your machine                                                            |

## Going from demo to production

| Area        | In the local demo                          | Before real people use it                                                                                                                                                 |
| ----------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Numbers     | The stand-in hands out ready-made profiles | [Fill the pool](./scripts/phase4/README.md) and back up `CREDENTIAL_ENCRYPTION_KEY`. Run `npm run profiles:delete` when the app alerts you                                |
| Account     | No checks                                  | Complete KYC and US 10DLC registration ([Account setup](https://docs.sent.dm/start/quickstart/account-setup))                                                             |
| Consent     | Made-up numbers and consent rows           | Have a lawyer check your consent wording. Keep proof of it, honor deletion requests and `STOP` ([Compliance](https://docs.sent.dm/start/advanced/compliance-regulations)) |
| Phone calls | Simulated, with no audio                   | Call one agent yourself, confirm with the code, and watch what a minute costs                                                                                             |
| Worker      | Runs all the time                          | Runs every minute ([why](#deploy-your-own)). `OPS_ALERT_WEBHOOK_URL` tells you when something needs a person                                                              |
| Secrets     | Made for each run                          | Plan how you'd rotate them. Add rate limits to signup                                                                                                                     |
| Sandbox     | Nothing reaches Sent                       | Read [Sandbox mode](https://docs.sent.dm/reference/api/test-mode): some endpoints always run live                                                                         |

## Extend with an AI coding agent

[`AGENTS.md`](./AGENTS.md) holds the layout, the commands and the rules to keep. [`prompts/starter-to-product.md`](./prompts/starter-to-product.md) walks an agent through making this your own. Give it Sent's docs too:

- **Sent Docs Index (`llms.txt`):** `https://docs.sent.dm/llms.txt` (full bundle: `https://docs.sent.dm/llms-full.txt`)
- **Sent Agent Skills:** `npx skills add https://github.com/sentdm/sent-plugin --skill sent`
- **Sent MCP Server:** Connect `https://mcp.sent.dm/mcp` (OAuth 2.1; reference tools with qualified names such as `sent:send_message`)

```bash
claude "Help me adapt this Sent starter to my product. Follow AGENTS.md and prompts/starter-to-product.md."
```

## Development & tests

```bash
npm run check         # formatting, lint, typecheck, full Vitest + Postgres RLS suite, and next build
npm run demo          # the real app and worker against a local stand-in for Sent (no API keys)
npm run doctor        # verify local environment, Node version, and Postgres setup
```

To check, fill, and empty the pool of Sender Profiles, or upgrade running agents, see [`scripts/phase4/README.md`](./scripts/phase4/README.md). For live tests on a disposable probe agent, see [`scripts/phase2/README.md`](./scripts/phase2/README.md).

## Related examples & resources

- [`sentdm-examples/webhook-receivers`](https://github.com/sentdm-examples/webhook-receivers) — Sent v2 webhook verification in Express, FastAPI, and Gin
- [`sentdm-examples/appointment-reminders`](https://github.com/sentdm-examples/appointment-reminders) — Two-way appointment reminders with automatic SMS/WhatsApp/RCS fallback
- [Sent SDKs](https://docs.sent.dm/sdks) · [Sent MCP & Skills](https://github.com/sentdm/sent-plugin) · [API Reference](https://docs.sent.dm/start) · [Error Catalog](https://docs.sent.dm/reference/api/errors) · Support (`support@sent.dm`)

## Contributing & security

Contributions are welcome. See [CONTRIBUTING.md](./CONTRIBUTING.md). Report security vulnerabilities privately via [SECURITY.md](./SECURITY.md) rather than opening a public issue.

## License

MIT. See [LICENSE](./LICENSE).
