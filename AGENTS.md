# AI Personal Assistant on Sent: working rules

A multi-tenant personal assistant built on Sent Agents, Next.js, and Postgres (with forced Row-Level Security).

**Sent docs & MCP:** Use `https://docs.sent.dm/llms.txt` for current Sent API/Agents documentation and connect `https://mcp.sent.dm/mcp` for live tool discovery. When referring to Sent MCP tools in docs or prompts, use qualified `ServerName:tool_name` syntax (for example, `sent:send_message`).

**Design:** each user gets one Sender Profile, one number, and one agent, and every profile inherits the organization's campaign. Read [docs/one-profile-per-user.md](docs/one-profile-per-user.md) before changing that.

**Live calls safety:** Don't make live Sent API calls, provision live agents, or text real phones unless the user explicitly asks. Keep `SENT_LIVE_CALLS_ENABLED=false` and `SENT_SANDBOX_MODE=true` by default.

## Protecting existing Sent resources

When your Sent account also hosts agents or numbers that aren't part of this project, set `SENT_PROTECTED_AGENT_IDS` and `SENT_PROTECTED_NUMBERS` in `.env.local` (comma-separated UUIDs and E.164 numbers). `src/lib/sent/guard.ts` refuses any request touching those IDs or numbers before it leaves the process, and `scripts/phase4/pool.ts` never hands out or deletes a profile that has a protected number. Never commit real agent UUIDs or real phone numbers—use fictional E.164 numbers (`+14155550100`, `+12125550101`) in docs, seeds, and tests.

## Layout

| Path                                             | What it holds                                                                                                              |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `src/app/`                                       | Pages and routes. Routes stay thin and call `src/lib`.                                                                     |
| `src/app/demo/`                                  | The public demo: made-up scenes that run the real policy and approval code                                                 |
| `src/components/`                                | Shared parts of the pages. `site.ts` holds the name, links and Deploy button                                               |
| `src/app/api/mcp/`                               | Where Sent calls our MCP tools                                                                                             |
| `src/app/api/webhooks/sent/[agentId]/`           | Per-agent webhook receiver. `agentId` is our internal UUID, not Sent's.                                                    |
| `src/lib/sent/`                                  | Isolated Sent v3 adapter: client, transport, guard, schemas, v2 HMAC webhooks                                              |
| `src/lib/app.ts`, `server.ts`                    | Dependency container and production wiring                                                                                 |
| `src/lib/env.ts`                                 | The only file in `src/` allowed to read `process.env`                                                                      |
| `src/lib/db/`                                    | Schema and client. `tenant()` sees one tenant's rows, `system()` none.                                                     |
| `src/lib/mcp/`                                   | MCP broker: token auth, owner check, policy, idempotent writes                                                             |
| `src/lib/tools/`                                 | Agent tools, registered in `index.ts`                                                                                      |
| `src/lib/providers/`                             | Calendar, email, and search: interfaces, fakes, Composio, Google, and Exa                                                  |
| `src/lib/provisioning/`                          | Signup, the profile pool, resumable agent setup, upgrades, and teardown                                                    |
| `src/lib/profile-clients.ts`                     | The Sent client for one tenant's profile, with that profile's own key                                                      |
| `src/lib/credentials.ts`, `vault.ts`             | AES-256-GCM encrypted per-tenant credentials and webhook secrets                                                           |
| `src/lib/approvals/`, `wakes.ts`, `reminders.ts` | Saved-action approvals (reply code & web `/approvals`) and agent wakes                                                     |
| `src/lib/calls.ts`                               | Phone calls: tools stay locked until the owner texts that call's code                                                      |
| `src/lib/jobs/`                                  | Durable Postgres job queue and workers                                                                                     |
| `src/lib/webhooks/`                              | Verified agent event handlers and `webhook-id` deduplication                                                               |
| `src/lib/web/`                                   | Provenance-checked `web_fetch`, SSRF address checks, HTML-to-text                                                          |
| `src/lib/instinct/`                              | Pure TypeScript policy, approval, and cron helpers (framework-agnostic)                                                    |
| `config/agent-v1/`                               | Active agent goal and skills                                                                                               |
| `config/agent/`                                  | Unmodified upstream `open-instinct` reference (hashes verified by test)                                                    |
| `drizzle/`                                       | SQL migrations (`0001_roles.sql` is hand-written for RLS roles)                                                            |
| `dev/`                                           | Local Postgres, stubs, `doctor.ts`, `smoke.ts`, and `vercel-database.ts`, which each production build on Vercel runs first |
| `scripts/phase0/`, `scripts/phase2/`, `phase3/`  | Opt-in live verification scripts                                                                                           |
| `scripts/phase4/`                                | Operator commands that check, fill, and empty the pool of Sender Profiles                                                  |
| `docs/`                                          | Why each user gets their own Sender Profile                                                                                |
| `tests/`                                         | Vitest suite. Global `fetch` is blocked. `*.db.test.ts` gets a real Postgres.                                              |

## Commands

- `npm install` — install dependencies (Node.js 22.12+).
- `npm run check` — formatting, ESLint (`--max-warnings=0`), typecheck, all Vitest tests (including RLS isolation), and production Next.js build. Run before committing.
- `npx vitest run tests/env.test.ts` — run a single test file.
- `npm run demo` (or `npm run local:smoke`) — build and run the real app + worker over HTTP against the local Sent stub (no API keys).
- `npm run doctor` — offline diagnostic check of Node, env schema, and Postgres (`-- --check-sent` tests `SENT_DM_API_KEY` read-only auth).
- `npm run local`, then `npm run chat -- --as maya|sam|stranger` — interactive local chat (requires `ANTHROPIC_API_KEY`).
- `npm run db:generate -- --name <change>` — generate a Drizzle migration after changing `src/lib/db/schema.ts`.
- `npm run profiles:check`, `profiles:save-template`, `profiles:fill`, `profiles:delete`, `agents:upgrade` — live operator commands. Run them only when the user asks.
- `npm run db:migrate` — apply migrations; `npm run worker` — run the standalone job worker.

## Adding a tool

1. Define it with `readTool` or `writeTool` in `src/lib/tools/` and register it in `src/lib/tools/index.ts`. Declare required external providers in `needs` so the tool stays hidden when unconfigured.
2. Declare capabilities in `prepare`. Any action that reaches other people must include a capability that `v1Policy()` answers with `"ask"`.
3. Make `write` safe to execute twice with the same `writeId`. Throw `ToolError` only when nothing was written.
4. Wrap third-party / external content in `wrapUntrusted`.
5. Add test arguments in `tests/isolation/every-tool.db.test.ts` and document the tool in `config/agent-v1/` (use `<!-- if tool_name -->` / `<!-- unless tool_name -->` for conditional lines). Users who already have an agent get it only after `npm run agents:upgrade`.
6. Call it only through the broker, which locks every tool while an unconfirmed phone call is on.

Any new table with `tenant_id` must enable the `ownRows()` policy and `FORCE ROW LEVEL SECURITY` in a migration.

## Server and security invariants

- Never use a fake provider against real Sent. `realProviders` in `src/lib/providers/index.ts` defines live capabilities.
- `web_fetch` opens only URLs recorded by `src/lib/web/provenance.ts`; never record model-invented URLs.
- Every module in `src/lib` starts with `import "server-only"`, except `src/lib/instinct` (which stays framework- and I/O-free).
- Caller ID can be faked and a tool call doesn't say that it came from a call, so never unlock a tool because of who is calling. Only the owner's texted code does (`src/lib/calls.ts`).
- `signupForPilot` answers `in_use` for a phone or login that belongs to someone else. Never return another login's number.
- Database errors must not carry values: `src/lib/db/client.ts` strips them. Keep it that way in logs.
- Keep pages as Server Components; put `"use client"` only on small interactive leaves and never pass secrets to client props.
- Read configuration only via `getEnv()` or `requireEnv()` in `src/lib/env.ts`. Never add `NEXT_PUBLIC_`, `VITE_`, or `EXPO_PUBLIC_` prefixes for server credentials.
- Fail closed on missing config, unknown callers, or unreadable policy.
- Key private rows by `tenant_id`, identify the caller strictly from the stored MCP token (never from tool arguments), and resolve webhook tenants by `(account_id, agent_id)`.
- The model never approves its own action: approvals require the owner's reply code or the signed-in `/approvals` page.
- Never log keys, tokens, webhook secrets, phone numbers, or message text. Never commit `.env*` files, realistic `sk_live_`/`sk_test_`/`whsec_` literals, test captures, or local databases.

## Sent API v3 & webhook invariants

- Route all Sent HTTP calls through `SentClient` in `src/lib/sent/client.ts`.
- Use canonical env var names: `SENT_DM_API_KEY` (a test profile's key, for scripts and `doctor` only), `SENT_SANDBOX_MODE=true` (JSON boolean `"sandbox": true` on `POST /v3/messages`), `SENT_LIVE_CALLS_ENABLED=false` (gates non-sandboxable `/v3/agents/*`), and `SENT_DM_WEBHOOK_SECRET` (optional standalone webhook secret; per-agent secrets live encrypted in Postgres).
- Remember the three endpoints that always execute live even with `"sandbox": true`: `DELETE /v3/webhooks/{id}`, `DELETE /v3/sender-profiles/{id}`, and `POST /v3/channels/whatsapp`.
- Every `POST`, `PUT`, and `PATCH` requires a deterministic `Idempotency-Key` matching `^[A-Za-z0-9_-]{1,255}$` (Sent silently ignores invalid keys, so `SentTransport` rejects them).
- `SentTransport` never retries automatically. Treat `5xx` and `409 CONFLICT_001` (`outcomeUnknown: true`) by reading state before retrying.
- Only `scripts/phase4` uses `SENT_ORG_API_KEY`, and it never goes on the server. App code gets a tenant's client from `app.sentFor(connection.accountId)`, which uses that profile's own key.
- Never put a used Sender Profile back in the pool, and never delete one that isn't in `sender_profiles`.
- A profile's `api_key` and a webhook's `signing_secret` appear once. Store them before doing anything else.
- Verify v2 (Svix) webhooks over raw bytes (`{webhook-id}.{webhook-timestamp}.{rawBody}`), support multiple space-separated `v1,{base64}` rotation signatures with `timingSafeEqual`, reject timestamp skew >300s, return 2xx only after storing the event, and deduplicate on `webhook-id`.
- Queue follow-up Sent calls as Postgres jobs in the same transaction (job payloads hold IDs only).

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->
