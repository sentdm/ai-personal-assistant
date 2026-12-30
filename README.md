# AI Personal Assistant (Sent Example)

A multi-tenant personal assistant reached by SMS and voice, built on [Sent Agents](https://docs.sent.dm), Next.js, and Postgres with Row-Level Security, an isolated MCP tool broker, and human-in-the-loop approvals.

[![CI](https://github.com/sentdm/ai-personal-assistant/actions/workflows/ci.yml/badge.svg)](https://github.com/sentdm/ai-personal-assistant/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js 22+](https://img.shields.io/badge/Node.js-22%2B-339933.svg)](https://nodejs.org/)

Each user signs up for a dedicated phone number, texts their assistant to manage calendar events, reminders, memory, web research, PDFs, and send-only email, and approves any external action before it runs.

**Try Sent in 2 min:** [Dashboard Playground](https://app.sent.dm) · **Docs:** [docs.sent.dm](https://docs.sent.dm)

![AI Personal Assistant overview](./assets/hero.png)

## Why this example

Building a multi-tenant AI assistant over messaging requires more than forwarding prompts to an LLM: you need strict tenant isolation across Postgres rows and MCP tool tokens, raw-body Svix webhook verification, stranger-message lockouts so non-owners cannot query private data, a separate Sent identity per user, and durable approval flows that never let a model approve its own writes. This example wires those pieces end to end on Sent API v3 and Sent Agents so you can run the full stack offline locally and inspect every boundary before going live.

## What you get

- **One Sender Profile, number, and agent per user:** Signup takes a ready-made profile from a pool and sets up an agent on it with that profile's own key. Every profile inherits your organization's brand, billing, and approved 10DLC campaign. Setup can resume, the `$10` monthly spend cap is read back before going live, and a departed user's profile is deleted after a day. [Why it's built this way](./docs/one-profile-per-user.md).
- **Isolated MCP tool broker (`/api/mcp`):** Authenticates each agent from a per-agent token (never from model arguments), enforces owner checks with post-stranger cooldowns, wraps external text in `<untrusted>` tags, and deduplicates retried writes.
- **Verified v2 (Svix) webhooks (`/api/webhooks/sent/[agentId]`):** Reads raw request bytes, verifies `webhook-id`, `webhook-timestamp` (5-minute skew window), and space-separated `v1,{base64}` rotation signatures with `timingSafeEqual`, deduplicates retries on `webhook-id` inside a Postgres transaction, and drains follow-up jobs asynchronously.
- **Human-in-the-loop approvals:** Risky external actions (sending email, calendar invites, cancellations) wait for either an owner reply code (`YES <code>`) or confirmation on the signed-in `/approvals` page.
- **Agents that recover:** Sent pauses an agent at its spend cap and a new month doesn't start it again, so a job resumes it once Sent allows that. When Sent ends the owner's conversation, the app opens a new one, unless they opted out. `STOP` and `START` are recorded against their consent, and any other stopped agent raises an alert.
- **Upgrades for agents that already run:** `npm run agents:upgrade` puts a new goal, skills, model, and tools on a few agents first, then the rest, and can roll back.
- **Zero-key offline demo (`npm run demo`):** Boots the real Next.js server, background worker, disposable local Postgres, and a local Sent stub over HTTP with fictional users (`+12125550101`, `+13125550102`)—no Sent API key or credits required.

## Quick start

Requires **Node.js 22.12+** and **Postgres 16 or 17** binaries locally (tests and local demo runs start and tear down a disposable Postgres instance automatically; if `initdb` is not on your `PATH`, set `PG_BIN` to your Postgres `bin` directory).

```bash
git clone https://github.com/sentdm/ai-personal-assistant.git && cd ai-personal-assistant
npm install
npm run demo          # zero-key end-to-end HTTP run against a local Sent stub
```

**Run diagnostics:**

```bash
cp .env.example .env.local
npm run doctor        # validates env schema, Node version, and local Postgres
```

**Chat locally with Claude playing the assistant:**

Add `ANTHROPIC_API_KEY` to `.env.local` (Sent keys are ignored by the local stub):

```bash
npm run local
```

In a second terminal:

```bash
npm run chat -- --as maya
```

Use `--as sam` for a second isolated tenant, or `--as stranger` to text Maya's assistant from an unknown fictional phone (`+14155550103`) and observe the owner-check refusal and 5-minute tool cooldown.

**What you should see:** `npm run demo` prints green checkmarks confirming owner linking, cross-tenant memory isolation, approval-gated email send, stranger lockout, scheduled reminder wake, and zero failed jobs.

## Local webhook setup

_(Not required for `npm run demo` or `npm run local`; required when connecting a live Sent account.)_

Sent rejects `localhost`, loopback, and private IP webhook URLs. To receive signed v2 webhook events locally:

1. Expose port `3000` over HTTPS:

   ```bash
   ngrok http 3000
   # or: cloudflared tunnel --url http://localhost:3000
   ```

2. Set `APP_BASE_URL=https://<your-tunnel-host>` in `.env.local`. When an agent is provisioned, `src/lib/provisioning/` registers a per-agent webhook at `https://<your-tunnel-host>/api/webhooks/sent/<agentId>` and stores the once-only signing secret encrypted in Postgres.
3. For manual testing against a dashboard webhook created at **Sent Dashboard → Webhooks → Add Webhook** (`https://app.sent.dm`), copy the signing secret into `SENT_DM_WEBHOOK_SECRET` and fire a signed test event without sending a live message:

   ```bash
   curl -X POST https://api.sent.dm/v3/webhooks/<YOUR_WEBHOOK_ID>/test \
     -H "x-api-key: $SENT_DM_API_KEY" \
     -H "Content-Type: application/json" \
     -d '{"event_type": "message.delivered"}'
   ```

## How this example uses Sent

All Sent API v3 calls, idempotency enforcement, resource guards, and v2 webhook signature verification are isolated under `src/lib/sent/`:

| Sent Capability                                                                                                  | What this example does                                                                                                                                                                                                                                    | Code                                                                                    | Docs / Try It                                                                                |
| ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Sent v3 REST Client (`POST /v3/messages`, `/v3/agents/*`, `/v3/channels`, `/v3/webhooks`)                        | Typed wrapper with `SENT_SANDBOX_MODE` boolean default on `POST /v3/messages`, `SENT_LIVE_CALLS_ENABLED` safety gate, and structured error/request ID surfacing                                                                                           | `src/lib/sent/client.ts`, `src/lib/sent/schemas.ts`, `src/lib/sent/errors.ts`           | [API Reference](https://docs.sent.dm/start) · [Playground](https://app.sent.dm)              |
| Idempotency & Transport Guard                                                                                    | Enforces `^[A-Za-z0-9_-]{1,255}$` on every `POST`/`PUT`/`PATCH`, blocks redirects, flags `CONFLICT_001` as `outcomeUnknown`, refuses agents and numbers you list as protected, and allows a Sender Profile to be deleted only when it is named in advance | `src/lib/sent/transport.ts`, `src/lib/sent/guard.ts`                                    | [Idempotency](https://docs.sent.dm/reference/api/idempotency)                                |
| Webhooks v2 (Svix HMAC-SHA256)                                                                                   | Captures raw bytes before JSON parsing, verifies multiple space-separated `v1,{base64}` rotation signatures with `timingSafeEqual`, and rejects >5 min timestamp skew                                                                                     | `src/lib/sent/webhooks.ts`, `src/lib/sent/webhook-handler.ts`                           | [Webhook Setup](https://docs.sent.dm/start/webhooks/getting-started)                         |
| Agent Event Processing & Deduplication                                                                           | Resolves per-agent encrypted secrets, deduplicates retries on `webhook-id` in Postgres, enforces stranger lockouts, settles reply-code approvals, and records `STOP` and `START`                                                                          | `src/lib/webhooks/agent-events.ts`, `src/app/api/webhooks/sent/[agentId]/route.ts`      | [Webhooks](https://docs.sent.dm/start/webhooks)                                              |
| Sender Profiles & 10DLC (`POST /v3/sender-profiles`)                                                             | Creates profiles that inherit the organization's brand, billing, and campaign, recovers from lost answers, stores each once-only profile key encrypted, and deletes a departed user's profile after a day                                                 | `scripts/phase4/`, `src/lib/provisioning/profile-pool.ts`, `src/lib/profile-clients.ts` | [Sender Profiles API](https://docs.sent.dm/start/advanced/sender-profiles-api)               |
| Multi-Tenant Provisioning & Teardown                                                                             | Creates each agent from your organization's template with this repo's goal and skills, registers and grants the MCP server, reads back the `$10` spend cap, sets up the webhook, and tears it all down again                                              | `src/lib/provisioning/`                                                                 | [Multi-Tenant Architectures](https://docs.sent.dm/start/advanced/multi-tenant-architectures) |
| Agent Upkeep (`GET /v3/agents/{id}/guardrails`, `POST /v3/agents/{id}/resume`, `POST /v3/agents/{id}/instances`) | Resumes an agent after a spend-cap pause, reopens the owner's ended conversation before a reminder, and alerts an operator about any other agent that isn't live                                                                                          | `src/lib/agent-health.ts`, `src/lib/owner-conversation.ts`, `src/lib/consent.ts`        | [API Reference](https://docs.sent.dm/start)                                                  |
| Agent Upgrades (`PATCH /v3/agents/{id}/draft`, `POST /v3/agents/{id}/deploy`)                                    | Puts goal, skills, model, and tools into one draft, reads it back, deploys it to a few agents first, and rolls back to the version each agent ran before                                                                                                  | `src/lib/provisioning/upgrades.ts`, `scripts/phase4/upgrade.ts`                         | [Upgrade guide](./scripts/phase4/README.md#upgrade-agents-that-already-run)                  |

## Going live: fill the pool

Signup needs a Sender Profile that is ready to use. You create those ahead of time from your own machine, because it takes an organization API key with the `admin` role. That key can delete every profile, so never put it on the server.

1. Have one `ACTIVE` US 10DLC campaign registered on your **organization**, not on a Sender Profile.
2. Save an agent as a template with the organization's key, and set `SENT_AGENT_TEMPLATE_ID`.
3. Check, then create one profile and test it before you create more:

   ```bash
   npm run profiles:check                         # reads only
   npm run profiles:fill -- --count 1 --live      # orders one real phone number
   ```

A number can take hours to arrive. You don't have to wait for it: the deployed server's cron job (`/api/cron/worker`) checks 10 waiting profiles a minute, each with its own key, and gives a profile to signup once its number works.

A campaign takes 49 numbers, counting one per profile plus any your organization holds. When the pool is empty, signup puts people on a waitlist. The full steps are in [`scripts/phase4/README.md`](./scripts/phase4/README.md).

### Change agents that already run

Signup reads `config/agent-v1/` once per agent. After you change it, deploy the server, then run this from the same commit:

```bash
npm run agents:upgrade -- --tag <new-tag>                     # counts, changes nothing
npm run agents:upgrade -- --tag <new-tag> --canary 2 --live   # the 2 oldest agents
npm run agents:upgrade -- --tag <new-tag> --all --live        # everyone else
```

It has run only against the local stub so far, so start with `--canary 1` and text that agent before the rest.

**Upgrading from the number-pool version?** Delete every account with the old version first. The migration refuses to run while anyone is still on the shared profile.

## Sandbox mode and live Sent Agents

- **Default sandbox for messaging (`SENT_SANDBOX_MODE=true`):** `sent.messages.send()` passes JSON boolean `"sandbox": true` (never the string `"true"`, a header, or a query parameter) by default so `POST /v3/messages` validates auth and schema and returns a simulated `202 QUEUED` response (`X-Sandbox: true`) without delivering messages or spending credits. Note that sandbox `POST /v3/messages` skips template lookup—a passing sandbox send does not prove a template slug is approved.
- **Three always-live endpoints:** The following endpoints ignore `"sandbox": true` and always execute live against real Sent resources:
  1. `DELETE /v3/webhooks/{id}`
  2. `DELETE /v3/sender-profiles/{id}`
  3. `POST /v3/channels/whatsapp`
- **Sent Agents live switch (`SENT_LIVE_CALLS_ENABLED=false`):** Sent Agents endpoints (`/v3/agents/*`) reject `"sandbox": true` with HTTP `400` and execute live. Until you set `SENT_LIVE_CALLS_ENABLED=true`, `SentClient` refuses non-loopback requests so accidental runs cannot provision agents or incur spend.
- **Brand-new account vs. live traffic:** A new Sent account can test immediately with `"sandbox": true` and the Dashboard Playground's 6 pre-built OTP/verification templates (500 sends/day) without KYC. Live custom messaging and Sent Agents require KYC, US 10DLC or toll-free verification, WhatsApp Business Account setup (if using WhatsApp), and approved custom templates.

## Configuration

See [`.env.example`](./.env.example) for every variable and how to generate secrets. Create API keys (`sk_test_*` for testing, `sk_live_*` for production) at [`https://app.sent.dm`](https://app.sent.dm). Never prefix server credentials with `NEXT_PUBLIC_`, `VITE_`, or `EXPO_PUBLIC_`.

| Variable                                                     | Required                          | Purpose                                                                                                                                                                        |
| ------------------------------------------------------------ | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `SENT_DM_API_KEY`                                            | Live scripts, `doctor`            | A test Sender Profile's API key (`sk_test_*` for dev/sandbox, `sk_live_*` for production). The app doesn't use it: each user's own profile key is stored encrypted in Postgres |
| `SENT_AGENT_TEMPLATE_ID`                                     | Live signup                       | The organization's agent template that new agents start from. Signup answers `503` until it is set                                                                             |
| `SENT_SANDBOX_MODE`                                          | No (default `true`)               | Sends JSON boolean `"sandbox": true` on `POST /v3/messages`                                                                                                                    |
| `SENT_LIVE_CALLS_ENABLED`                                    | No (default `false`)              | Safety gate blocking non-loopback Sent calls until explicitly enabled                                                                                                          |
| `SENT_PROFILE_ID`                                            | Live scripts                      | UUID of the test Sender Profile that `SENT_DM_API_KEY` belongs to                                                                                                              |
| `SENT_DM_WEBHOOK_SECRET`                                     | Optional                          | Sent v2 webhook signing secret for standalone verification/testing (provisioned agents store per-agent secrets encrypted in Postgres)                                          |
| `SENT_ORG_API_KEY`, `SENT_CAMPAIGN_ID`                       | Pool scripts, never on the server | Organization key with the `admin` role, and Sent's UUID for the 10DLC campaign every profile inherits                                                                          |
| `SENT_PROTECTED_AGENT_IDS`, `SENT_PROTECTED_NUMBERS`         | Optional                          | Comma-separated UUIDs / E.164 numbers that `SentClient` and the pool will never touch                                                                                          |
| `APP_BASE_URL`                                               | Live / Webhooks                   | Public HTTPS origin (`ngrok` URL locally or production domain)                                                                                                                 |
| `DATABASE_URL`, `DATABASE_MIGRATION_URL`                     | Deployed / `npm run dev`          | Postgres 16+ URLs (`DATABASE_URL` must use a non-superuser role subject to RLS); omitted in `npm run demo` and `npm test`                                                      |
| `CREDENTIAL_ENCRYPTION_KEY`, `CREDENTIAL_ENCRYPTION_KEY_ID`  | Deployed / `npm run dev`          | 32-byte base64 AES-256-GCM key (`openssl rand -base64 32`) and key label for encrypted secrets                                                                                 |
| `BETTER_AUTH_SECRET`, `CRON_SECRET`                          | Deployed                          | Better Auth session signing secret (32+ chars) and `/api/cron/worker` bearer secret                                                                                            |
| `COMPOSIO_*`, `GOOGLE_*`, `EXA_API_KEY`, `ANTHROPIC_API_KEY` | Optional                          | Optional integrations—when omitted, dependent tools and skills hide automatically                                                                                              |

## Going from demo to production

Before flipping `SENT_SANDBOX_MODE=false` / `SENT_LIVE_CALLS_ENABLED=true` and serving real users, review what the local demo simplifies:

| Area                      | Simplified in local demo                                                                                                      | Required for production                                                                                                                                                                                                                                         |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sender Profiles & numbers | The local stub hands out ready-made profiles                                                                                  | Fill the pool with real profiles, back up `CREDENTIAL_ENCRYPTION_KEY` (Sent shows each profile's key once), and run `npm run profiles:delete` when the app alerts that one is due ([Pool guide](./scripts/phase4/README.md))                                    |
| Channels & KYC            | Runs against a local Sent stub (`npm run demo`) and defaults `POST /v3/messages` to `"sandbox": true` (skips template lookup) | Complete KYC, US 10DLC or toll-free verification, WhatsApp Business Account setup (if used), and template approval ([Account Setup](https://docs.sent.dm/start/quickstart/account-setup))                                                                       |
| Sandbox caveats           | Safe for `POST /v3/messages`                                                                                                  | `DELETE /v3/webhooks/{id}`, `DELETE /v3/sender-profiles/{id}`, and `POST /v3/channels/whatsapp` ignore `"sandbox": true` and run live; `/v3/agents/*` has no sandbox ([Sandbox Mode](https://docs.sent.dm/reference/api/test-mode))                             |
| Consent & Opt-outs        | Uses fictional E.164 numbers (`+12125550101`, `+14155550100`) and local consent rows                                          | Capture unbundled prior express written consent (TCPA/CTIA, GDPR/PECR, Meta), store auditable proof, honor GDPR deletion requests, and mirror opt-outs via `PATCH /v3/contacts/{id}` ([Compliance](https://docs.sent.dm/start/advanced/compliance-regulations)) |
| Webhook processing        | Local stub delivers directly to `127.0.0.1`                                                                                   | Acknowledge `2xx` only after persisting `webhook-id` dedup rows, process side effects via durable job queue (`/api/cron/worker` + `after()`), and support 24-hour signing-secret rotation ([Webhooks](https://docs.sent.dm/start/webhooks/getting-started))     |
| Storage, Auth & Secrets   | Disposable local Postgres + generated dev encryption key                                                                      | Managed Postgres 16+ with non-superuser RLS role, KMS/vault-managed encryption key rotation, Better Auth over HTTPS, and rate-limited signup/send routes                                                                                                        |
| Idempotency               | Generated per local test operation                                                                                            | Derive deterministic keys from immutable domain IDs matching `^[a-zA-Z0-9_-]{1,255}$` (dots, spaces, and `@` are silently ignored by Sent) and treat `409 CONFLICT_001` as outcome-unknown ([Idempotency](https://docs.sent.dm/reference/api/idempotency))      |

## Extend with an AI coding agent

This repository includes [`AGENTS.md`](./AGENTS.md) with project layout, test commands, and Sent invariants, plus [`prompts/starter-to-product.md`](./prompts/starter-to-product.md) for guided adaptation. Give your coding agent live Sent context:

- **Sent Docs Index (`llms.txt`):** `https://docs.sent.dm/llms.txt` (full bundle: `https://docs.sent.dm/llms-full.txt`)
- **Sent Agent Skills:** `npx skills add https://github.com/sentdm/sent-plugin --skill sent`
- **Sent MCP Server:** Connect `https://mcp.sent.dm/mcp` (OAuth 2.1; reference tools with qualified names such as `sent:send_message`)

```bash
claude "Help me adapt this Sent starter to my product. Follow AGENTS.md and prompts/starter-to-product.md."
```

## Development & tests

```bash
npm run check         # formatting, lint, typecheck, full Vitest + Postgres RLS suite, and next build
npm run demo          # full HTTP + worker + local Sent stub end-to-end smoke run (no API keys)
npm run doctor        # verify local environment, Node version, and Postgres setup
```

To check, fill, and empty the pool of Sender Profiles, or upgrade running agents, see [`scripts/phase4/README.md`](./scripts/phase4/README.md). For live tests on a disposable probe agent, see [`scripts/phase2/README.md`](./scripts/phase2/README.md).

## Related examples & resources

- [`sentdm-examples/webhook-receivers`](https://github.com/sentdm-examples/webhook-receivers) — Sent v2 webhook verification in Express, FastAPI, and Gin
- [`sentdm-examples/appointment-reminders`](https://github.com/sentdm-examples/appointment-reminders) — Two-way appointment reminders with automatic SMS/WhatsApp/RCS fallback
- [Sent SDKs](https://docs.sent.dm/sdks) · [Sent MCP & Skills](https://github.com/sentdm/sent-plugin) · [API Reference](https://docs.sent.dm/start) · [Error Catalog](https://docs.sent.dm/reference/api/errors) · Support (`support@sent.dm`)

## Contributing & security

Contributions are welcome—see [CONTRIBUTING.md](./CONTRIBUTING.md). Report security vulnerabilities privately via [SECURITY.md](./SECURITY.md) rather than opening a public issue.

## License

MIT. See [LICENSE](./LICENSE).
