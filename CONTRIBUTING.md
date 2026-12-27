# Contributing

Thank you for helping improve this Sent example repository.

## Development Setup

1. Install **Node.js 22.12+** and **Postgres 16 or 17** locally.
2. Install dependencies:

   ```bash
   npm install
   ```

3. Run the full offline verification suite before opening a pull request:

   ```bash
   npm run check
   npm run demo
   ```

## Pull Request Guidelines

- Keep all Sent API calls, schemas, transport guards, and v2 webhook verification isolated under `src/lib/sent/`.
- Follow the tool, security, and Sent API invariants in [`AGENTS.md`](./AGENTS.md).
- Never commit `.env*` files, API keys, realistic webhook secret literals, real phone numbers, or customer PII. Use fictional E.164 numbers (`+14155550100`, `+12125550101`) and construct synthetic test secrets dynamically at runtime.
- If you modify `src/lib/db/schema.ts`, generate a Drizzle migration with `npm run db:generate -- --name <change>` and ensure any new tenant table includes `FORCE ROW LEVEL SECURITY`.
- Keep PRs focused and include tests covering new behavior or bug fixes.
