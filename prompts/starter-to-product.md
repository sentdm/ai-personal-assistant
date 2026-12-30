# Starter-to-Product Customization Guide

Use this prompt with your AI coding agent (Claude Code, Codex, Cursor, Windsurf, or Antigravity) to adapt this Sent Agents example to your own product without breaking security or messaging invariants.

## Copy-Paste Agent Command

```bash
claude "Read AGENTS.md and prompts/starter-to-product.md. Help me customize this Sent personal assistant starter for my use case while keeping all tests, RLS policies, idempotency checks, and v2 webhook verification passing."
```

## Customization Prompt

Before editing code, gather my product requirements across these seven areas:

1. **Assistant role & domain tools:** Ask what domain tools my assistant needs (for example, CRM lookup, order status, booking, or support triage) and which actions require human approval before executing.
2. **Persona & skills (`config/agent-v1/`):** Update `config/agent-v1/goal.md` and skill files so every offered tool is documented and conditional markers (`<!-- if tool_name -->` / `<!-- unless tool_name -->`) stay valid under `tests/agent/definition.test.ts`.
3. **Providers & graceful degradation (`src/lib/providers/`, `src/lib/env.ts`):** Gate any new third-party APIs behind environment variables in `src/lib/env.ts` and `.env.example`, and hide tools automatically when optional credentials are unset.
4. **Compliance & channels:** Confirm how user consent is recorded during `/signup`, how opt-outs mirror to Sent (`PATCH /v3/contacts/{id}`), and whether SMS-only or multi-channel fallback (SMS/WhatsApp/RCS) is needed.
5. **Phone calls:** Ask whether numbers should take calls, which cost money by the minute. If so, keep the texted code that unlocks the tools (`src/lib/calls.ts`). If not, remove `voice` from `MODELS` in `src/lib/provisioning/agent-definition.ts`.
6. **Name and look:** Change `src/components/site.ts`, the colors in `src/app/globals.css`, the icons and `src/app/opengraph-image.png`.
7. **Production deployment:** On Vercel, the Deploy button sets up most of this. Elsewhere, configure managed Postgres (with the restricted `instinct_app` RLS role), Better Auth over HTTPS, `APP_BASE_URL`, `CRON_SECRET`, and a KMS-backed `CREDENTIAL_ENCRYPTION_KEY`. Run the worker every minute. Then fill the pool of Sender Profiles with `scripts/phase4/README.md`.

## Non-Negotiable Invariants to Preserve

- Keep all Sent v3 HTTP calls and webhook verification inside `src/lib/sent/`.
- Keep `SENT_DM_API_KEY`, `SENT_DM_WEBHOOK_SECRET`, `SENT_ORG_API_KEY`, and all database/provider secrets strictly server-side (`import "server-only"`, zero `NEXT_PUBLIC_` prefixes).
- Keep `SENT_SANDBOX_MODE=true` default on `POST /v3/messages` and `SENT_LIVE_CALLS_ENABLED=false` guard for Sent Agents endpoints in `.env.example`.
- Preserve deterministic `Idempotency-Key` headers matching `^[A-Za-z0-9_-]{1,255}$` on all mutations and treat `409 CONFLICT_001` as outcome-unknown.
- Preserve raw-body v2 Svix HMAC-SHA256 verification (multi-signature rotation + 5-minute replay window + `timingSafeEqual`) and transactional `webhook-id` deduplication.
- Keep one Sender Profile, number, and agent per user (`docs/one-profile-per-user.md`), and keep `SENT_ORG_API_KEY` off the server.
- Never allow an LLM or tool argument to supply `tenant_id`, `user_id`, or `x-profile-id`, or to self-approve an external write.
- Use `https://docs.sent.dm/llms.txt` and `https://mcp.sent.dm/mcp` (referencing MCP tools as `sent:send_message`, etc.) when looking up Sent v3 capabilities.
- Finish by running `npm run check` and `npm run demo` with zero errors.
