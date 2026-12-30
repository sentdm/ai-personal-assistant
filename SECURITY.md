# Security Policy

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Report security issues privately to **security@sent.dm** with:

- A clear description of the vulnerability and affected file paths
- Reproduction steps or a minimal proof of concept
- Any suggested remediation

We will acknowledge receipt within 2 business days and coordinate disclosure after a fix is verified.

## Security Design Invariants

If you fork or deploy this example in production, preserve these security controls:

1. **Server-only credentials:** Never expose `SENT_DM_API_KEY`, `SENT_ORG_API_KEY`, `SENT_DM_WEBHOOK_SECRET`, `DATABASE_URL`, `CREDENTIAL_ENCRYPTION_KEY`, `BETTER_AUTH_SECRET`, `CRON_SECRET`, or third-party OAuth keys via `NEXT_PUBLIC_`, `VITE_`, or `EXPO_PUBLIC_` variables.
2. **Tenant isolation:** Give each user their own Sender Profile and use only that profile's key for them. Keep `SENT_ORG_API_KEY` off the server, because it can delete every profile. Keep Postgres Row-Level Security (`FORCE ROW LEVEL SECURITY`) enabled on all tenant tables and run the app under a non-superuser role without `BYPASSRLS`. Derive tenant identity exclusively from stored MCP tokens or authenticated sessions—never from tool arguments or untrusted request bodies.
3. **v2 Webhook signature verification:** Always verify Sent v2 (Svix) HMAC-SHA256 signatures over raw request bytes (`{webhook-id}.{webhook-timestamp}.{rawBody}`), reject timestamps older than 5 minutes, support multiple space-separated `v1,{base64}` rotation signatures with constant-time comparison, and deduplicate on `webhook-id`.
4. **Human-in-the-loop approvals:** Never allow an agent or LLM to approve its own external writes (email sends, calendar invites/cancellations). Require owner reply-code verification or signed-in `/approvals` confirmation.
5. **No real PII or secrets in commits:** Use only fictional E.164 numbers (`+14155550100`, `+12125550101`) and runtime-generated test secrets in fixtures and tests.
