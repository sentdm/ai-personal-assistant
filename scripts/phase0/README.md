# Phase 0: live experiments

Opt-in live experiment scripts for verifying Sent Agents API behavior. The test agent, its MCP server, and its webhook should be cleaned up with `npm run phase0:cleanup run` after testing.

**These scripts are live.** Everything except the preflight can change a real account, text real phones and cost money. Get the account owner's go-ahead first. The scripts share the profile with the protected agent. The write guard in `lib.ts` refuses any request that isn't on its list for the test agent.

## Commands

All of them need `.env.local`.

| Command                                | What it does                                                                                            |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `npm run phase0:preflight`             | Reads account status with GET requests only                                                             |
| `npm run phase0:server`                | Runs the test MCP server and webhook receiver on port 8787. It needs an HTTPS tunnel.                   |
| `npm run phase0:webhook`               | Manages the test webhooks                                                                               |
| `npm run phase0:setup-agent <step>`    | Creates, connects, checks and deploys the agent. Won't deploy unless Sent reports a cap of $10 or less. |
| `npm run phase0:instances <step>`      | Creates, lists, wakes and ends conversations, and answers decisions                                     |
| `npm run phase0:voice <step>`          | Shows, enables, binds or unbinds voice on the test number                                               |
| `npm run phase0:cleanup [run\|verify]` | Turns off voice and deletes the agent. Never removes a number.                                          |

Phase 2 runs these scripts again through [its own commands](../phase2/README.md). Output goes to `scripts/phase0/results/`. Git ignores it because it holds message text.

## Tests

Ticked means it has a result.

- [x] **S1** Caller identity: tool calls carry none
- [x] **S2** Opening and closing: a stopped stranger can't come back
- [x] **S3** Sole-instance rule: held in 9 stranger calls and 39 API cycles, short of the planned 60 trials. Sent's written answer is still needed.
- [x] **S4** Leaks outside our tools: built-in tools stay with the current contact. `brand.get` and `account.get` not tested.
- [x] **R1, R2** VM and browser: none
- [x] **R3 to R7** Not applicable without a VM
- [x] **M1** Tool timeouts: about 20 seconds, by text
- [x] **M2** Repeats: Sent didn't retry
- [ ] **M3** Result size
- [x] **M4** Approval rules, by text
- [ ] **M5** Cutting access mid-conversation
- [ ] **V1** Voice routing: binding works, but no call was placed
- [ ] **V2** Call or text
- [ ] **V3** Shared history
- [ ] **C1** Campaign fit: needs Sent compliance
- [ ] **C2** STOP scope
- [x] **C3** Teardown: agent, MCP server and webhook deleted. Numbers kept on purpose.
- [ ] **New** Does stopping an instance cancel a turn that is already running?
