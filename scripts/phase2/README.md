# Phase 2: one live user

**These commands are live.** They can change a real account, text real phones and cost money. Get the account owner's go-ahead first. Every request passes the guard that keeps us off the protected agent and its number. No command removes a number.

## Before the session

1. In `.env.local`, set the `SENT_*`, `DATABASE_*`, `CREDENTIAL_*`, `GOOGLE_*` and `EXA_API_KEY` values, `APP_BASE_URL`, `LIVE_SENDER_NUMBER`, `PHASE0_SENDER_NUMBERS`, `OWNER_PHONE` and `STRANGER_PHONE`. `LIVE_SENDER_NUMBER` must be a free number on the profile and not the first test number.
2. The app and worker must be running at `APP_BASE_URL` with the same database, encryption key, and Google and Exa settings.
3. Run `npm run db:migrate`.
4. Install `ngrok`, for the probe agent only.

## 1. Set up the live user

```bash
npm run live:provision -- register --name "Their name" --tz America/New_York
npm run google:connect
npm run google:connect -- check
npm run live:provision -- check
npm run live:provision -- run --live
```

`register` saves the user in our database. `google:connect` prints a link to sign in with. Its `check` makes one temporary event on their calendar and deletes it. `live:provision -- check` only reads. `run --live` creates and deploys the agent with a $10 monthly cap, and refuses if Sent doesn't report that cap.

If `run` stops, fix what it says and run it again with the same `APP_BASE_URL`. It continues where it stopped. `npm run live:provision -- status` shows how far it got.

## 2. L1 to L7, on a probe agent

The probe is a separate, disposable agent on the first number in `PHASE0_SENDER_NUMBERS`, capped at $10 in total. In three terminals:

```bash
ngrok http 8787
```

```bash
npm run live:server
```

```bash
npm run live:tests -- setup --live
npm run live:tests -- all --live
```

Each test says who should text what. To run one alone, replace `all` with its name, such as `L5`. The order is L2, L4, L5, L6, L7, L1, L3, because L1 ends the stranger's conversation for good and L3 needs one that has ended.

## 3. Clean up

```bash
npm run live:cleanup -- run
```

This deletes the probe agent, its MCP server and its webhook. The live user's agent and every number stay.

Results are in `scripts/phase2/results/`. Git ignores them because they hold message text. Update the stand-in in `dev/sent-stub/` if live Sent behavior changes.
