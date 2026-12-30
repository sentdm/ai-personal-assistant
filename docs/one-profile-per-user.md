# Why each user gets their own Sender Profile

Each user gets one Sender Profile, one US 10DLC number for texts and calls, and one agent. The profile inherits the organization's brand, billing and approved 10DLC campaign. The agent starts from an organization template, and this repo overrides its goal, skills, model and limits.

```text
Organization      brand, billing, one approved campaign, one agent template
 ├─ Profile A     its own key, number, agent, webhook and tool token  →  Maya
 ├─ Profile B     its own key, number, agent, webhook and tool token  →  Sam
 └─ Profile C     its own key and number, ready in the pool           →  next signup
```

This follows the model Sent [recommends for platforms](https://docs.sent.dm/start/advanced/multi-tenant-architectures): one organization, one profile per tenant. The reasons below are the ones that matter for a personal assistant.

## Why one agent per user

- **A tool call names the agent, never the person.** Sent calls our tools with the agent's token and no contact, conversation or user ID. If users shared an agent, our server couldn't tell whose calendar to open.
- **Limits and routes belong to the agent.** Each user gets their own spend cap, webhook, tool permissions and phone line. A number sends its calls to one agent.

## Why one profile per user

| Option                                               | Why we did or didn't pick it                                                                                                                                                                                                                                                                  |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One agent for everybody                              | The server can't tell users apart.                                                                                                                                                                                                                                                            |
| One profile, with an agent and number for each user  | This is how the example first worked. Sent's built-in history tool reads by profile and contact, so agents on one profile can see each other's texts with the same person. In our test it returned 46 messages to an agent that had exchanged 23. One key also controlled every user's agent. |
| One profile per user, with its own brand or campaign | Right when each tenant is a business. People signing up for an assistant have no business to register.                                                                                                                                                                                        |
| A separate Sent account per user                     | No API creates accounts, so each user would have to open one by hand.                                                                                                                                                                                                                         |
| **One profile per user, inheriting the rest**        | Chosen. Contacts, texts, number and key are separate. Only the brand, campaign and bill are shared.                                                                                                                                                                                           |

A leaked profile key exposes one user. The server resolves each webhook by profile and agent together, and refuses a pair that doesn't match.

## Why they inherit one campaign

A campaign describes who is texting and why. Here that is the same for every user: one company, one assistant. Inheriting it means a new user waits for a number but not for another carrier review.

Register the campaign on the **organization**. Campaigns pass down to profiles, never up or sideways, so one registered on a profile can't be shared.

## Why the pool holds profiles, not numbers

A profile can't inherit a number, and the API can't move one to it. Numbers you buy for the organization also use up the campaign's 49 places. So we create profiles ahead of time, each with its one number, and signup takes a whole profile.

- **The powerful key stays off the server.** Creating a profile needs an organization key with the `admin` role, which can also delete every profile. An operator runs the scripts that create and delete profiles. The server holds only profile keys, encrypted.
- **Numbers can take a while.** On 2026-12-30 we ordered 48. The first was ready in 5 seconds, nine were ready within 5 minutes, and the other 39 were still waiting then. Nobody should sit through that on a signup page. The server asks about the waiting ones every minute, each with its own key, and signup can use one as soon as its number works.
- **A used profile is never handed on,** because its text history stays with it. After a user leaves, it rests for a day and is then deleted.

When the pool is empty, signup puts people on a waitlist.

## Why a template, if the repo overrides it

The template gives every agent the same starting point, and lets someone design that in Sent's dashboard. Save it with the organization's key: a template saved by one profile can't be used by the others.

The repo still decides what the agent says and does. Only a template's name and description can be edited, and changing it never updates agents that already exist. Files in `config/agent-v1/` are reviewed, versioned and tested against the tools each deployment has. They reach existing agents when an operator runs `npm run agents:upgrade`.

A template can also carry a webhook and spend limits, and creating an agent has no override for either. Setup therefore applies its own cap, reads the draft back, and refuses to deploy if the goal, skills or webhook aren't ours.

If you never design agents in the dashboard, you could drop the template and send the whole definition as JSON.

## What it costs

- **About 48 users per campaign.** The limit is 49 numbers: one per inheriting profile, plus any the organization holds, which is usually one. Sent's docs don't say which campaign a profile inherits when there are several, so the pool scripts refuse to run unless there is exactly one.
- **Idle numbers.** Each profile in the pool holds one. Sent's API listed no 10DLC number fee when we checked on 2026-12-30, so ask before you fill it.
- **A key you must not lose.** Sent shows each profile's key once. If you lose `CREDENTIAL_ENCRYPTION_KEY`, every profile becomes unusable.
- **One more lookup per tool call,** to read and decrypt that user's key.
- **Shared standing.** Everyone sends under one registration, so trouble with one user's messages can affect the rest.

## What we haven't confirmed

- Whether a STOP, or Sent's limit on how often a contact is texted, carries across profiles that share a campaign.
- Whether deleting a profile always frees its place. Sent calls that cleanup best effort and doesn't report the result, so `npm run profiles:check` shows a best and a worst case.
- How a real phone call goes. One live agent has had its phone line since 2026-12-30, but nobody has called it yet. Sent first reported the route as `agent_pending`, and says that calls can take about an hour to follow.
- How an agent behaves on one of these profiles over time. We have set up and removed agents on them live, but only for a short while.
- Whether an agent that Sent paused at its spend cap resumes as documented, and whether an upgrade rolls back. Both are tested only against our local stand-in for Sent. We upgraded one live agent on 2026-12-30.

## When to choose something else

- **Your tenants are businesses** that text under their own name: give each profile its own brand and campaign.
- **Everyone may see the same data,** such as a store's support line: one agent on one profile is simpler.
- **You expect more than 48 users soon:** talk to Sent about a second campaign first.

## Where it is in the code

| Part                                                   | Code                                                          |
| ------------------------------------------------------ | ------------------------------------------------------------- |
| Create, check and delete profiles (operator)           | [`scripts/phase4/`](../scripts/phase4/README.md)              |
| Check new numbers, reserve and release profiles        | `src/lib/provisioning/profile-pool.ts`, `signup.ts`           |
| Set up the agent from the template and check it        | `src/lib/provisioning/provisioner.ts`                         |
| Phone calls: the line, and the code that unlocks tools | `src/lib/provisioning/voice.ts`, `src/lib/calls.ts`           |
| Use one user's own key                                 | `src/lib/profile-clients.ts`                                  |
| Refuse to delete any profile but the one named         | `src/lib/sent/guard.ts`                                       |
| Upgrade existing agents in stages (operator)           | `src/lib/provisioning/upgrades.ts`                            |
| Resume an agent, reopen a conversation                 | `src/lib/agent-health.ts`, `owner-conversation.ts`            |
| Tests for sharing, reuse and lost answers              | `tests/provisioning/profile-pool.db.test.ts`, `tests/phase3/` |
