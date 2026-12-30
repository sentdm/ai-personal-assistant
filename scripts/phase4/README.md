# The pool of Sender Profiles, and upgrades

Why it works this way is in [Why each user gets their own Sender Profile](../../docs/one-profile-per-user.md).

**These commands are live.** Each profile buys a phone number, which costs money while it waits. A deleted profile and its number can't be brought back. Get the account owner's go-ahead first.

Run them on your own machine. They use the organization's `admin` key, which can delete every Sender Profile, so never put it on the server.

## Settings

In `.env.local`:

- `SENT_ORG_API_KEY`, `SENT_CAMPAIGN_ID` and `SENT_AGENT_TEMPLATE_ID`.
- `SENT_LIVE_CALLS_ENABLED=true`. Set it back to `false` afterwards.
- `CREDENTIAL_ENCRYPTION_KEY` and `CREDENTIAL_ENCRYPTION_KEY_ID`, the same as on the server. With another encryption key the server can't read the profiles' keys, and Sent shows each key only once. Keep a copy somewhere safe: if this key is lost, so is every profile.
- `DATABASE_URL`, for the server's database but with the login `instinct_pool`. That login can reach only what these commands need: the pool's table, the releases, and which agent is on which profile. Create it once, as the database's owner:

  ```sql
  CREATE ROLE instinct_pool LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '...';
  GRANT USAGE ON SCHEMA public TO instinct_pool;
  GRANT SELECT, INSERT, UPDATE, DELETE ON sender_profiles TO instinct_pool;
  -- For agents:upgrade. The other columns of agents hold secrets.
  GRANT SELECT (id, status, sent_account_id, sent_agent_id, created_at) ON agents TO instinct_pool;
  GRANT SELECT, INSERT, UPDATE ON agent_releases, agent_rollouts TO instinct_pool;
  ```

The server needs `SENT_AGENT_TEMPLATE_ID` too. Until it is set, signup answers 503.

## Check

```bash
npm run profiles:check
```

It only reads, and works before the database is migrated. It fails if the organization doesn't have exactly one `ACTIVE` campaign, the one in `SENT_CAMPAIGN_ID`, or if other profiles can't use the template. It also shows Sent's fees and how many profiles still fit.

If there is no template yet, save one with the organization's key. One saved by a profile can't be shared.

```bash
npm run profiles:save-template -- --agent <agent ID> --name "Personal Assistant" --live
```

## Fill

```bash
npm run profiles:fill -- --count 1 --live
```

Run one at a time. It creates the profiles and checks each number once. A number can take hours to arrive, and you don't need to wait: the server's worker asks about 10 waiting profiles each time it runs, which should be every minute, each with its own key, and signup can use one as soon as its number is `ACTIVE`. The job's answer counts them under `pool`.

If the command stops, run it again: unfinished profiles count toward `--count`, so it doesn't buy more. `--count 0` finishes creates that were cut off, and says what each waiting profile waits for.

If the answer to a create is lost, run it again within 23 hours. After that the key can't be recovered, and `profiles:delete` removes that profile.

## Delete

```bash
npm run profiles:delete
npm run profiles:delete -- --live
```

Without `--live` it only lists them. It takes profiles whose tenant left more than a day ago, and those whose key was lost. It leaves one alone if the name isn't ours or if it has a number we don't know or one listed in `SENT_PROTECTED_NUMBERS`. Nothing runs this for you. The app sends a `profile_deletion_due` alert every day until it is done.

Sent doesn't say whether a deleted profile's number came off the campaign, so `profiles:check` shows the best and the worst case.

## Upgrade agents that already run

Signup reads `config/agent-v1/` once per agent. After you change the goal, a skill, the model or a tool, only new users get it until you run this:

```bash
npm run agents:upgrade -- --tag 2027-01-reminders                     # counts, changes nothing
npm run agents:upgrade -- --tag 2027-01-reminders --canary 2 --live   # the 2 oldest agents
npm run agents:upgrade -- --tag 2027-01-reminders --all --live        # everyone else
npm run agents:upgrade -- --tag 2027-01-reminders --rollback --live   # back to what each one ran
```

Deploy the server first and run this from the same commit, because Sent can only grant tools that the server already offers. It doesn't use the organization's key.

An agent from before phone calls also gets its number set up for them. Sent took 22 seconds for that on 2026-12-30, so allow about a minute per agent. A rollback turns calls off again for an agent that didn't have them.

Each agent gets everything in one new version, and only after Sent reads the draft back as we sent it. You can stop it at any time and run it again. It skips agents that aren't live, because a deploy would also resume a paused one. A tag stands for one set of contents, so a new change needs a new tag.

## Moving off the shared profile

1. Delete every account while the old version is deployed, because the new version can't reach those agents. No number is removed.
2. Run `npm run db:migrate`. It refuses while a tenant is still on the shared profile.
3. Deploy. Remove `SENT_DM_API_KEY`, `SENT_PROFILE_ID`, `SENT_ORG_API_KEY` and `LIVE_SENDER_NUMBER` from the server's settings.
4. Fill one profile, sign up with it and test it before filling more.
