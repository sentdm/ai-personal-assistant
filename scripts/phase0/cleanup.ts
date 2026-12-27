/**
 * Removes every test resource and checks the result: `cleanup.ts run | verify`. Safe to run
 * again after a failure. Contacts stay, because the profile's other agent may use them too.
 */
import {
  newWrite,
  organizationClient,
  profileClient,
  readState,
  run,
  saveState,
  show,
  testNumber,
} from "./lib";

/** Records what a step did and lets the others run even if it failed. */
async function step(name: string, work: () => Promise<unknown>): Promise<void> {
  try {
    show({ step: name, result: (await work()) ?? "done" });
  } catch (error) {
    show({ step: name, failed: String(error) });
    process.exitCode = 1;
  }
}

async function verify(): Promise<void> {
  const sent = profileClient();
  const { agentId } = readState();
  const agents = await sent.agents.list();
  const channels = await sent.channels.list();
  const left = {
    agent: agents.items.some((a) => a.id === agentId),
    agents_named_probe: agents.items.filter((a) => a.name === "Probe").length,
    profile_webhooks: (await sent.webhooks.list()).webhooks.length,
    org_webhooks: (await organizationClient().webhooks.list()).webhooks.length,
    voice: channels.voice
      ?.filter((v) => v.number === testNumber())
      .map(({ status, routes_to, agent_id }) => ({
        status,
        routes_to,
        agent_id,
      })),
  };
  show(left);
  if (left.agent || left.agents_named_probe || left.org_webhooks)
    process.exitCode = 1;
}

run({
  verify,
  run: async () => {
    const sent = profileClient();
    const { agentId, mcpServerId, webhooks } = readState();
    const { voice } = await sent.channels.list();
    if (voice?.some((v) => v.number === testNumber()))
      await step("turn off voice", () =>
        sent.channels.updateVoiceNumber(
          testNumber(),
          { agent_id: null, status: "INACTIVE" },
          newWrite("cleanup-voice"),
        ),
      );
    if (webhooks?.org)
      await step("delete org webhook", () =>
        organizationClient().webhooks.delete(webhooks.org!.id),
      );
    if (agentId) {
      if (mcpServerId)
        await step("disconnect MCP server", () =>
          sent.mcpServers.delete(agentId, mcpServerId),
        );
      const { status } = await sent.agents.get(agentId);
      if (status === "live" || status === "paused")
        await step("stop agent", () =>
          sent.agents.stop(agentId, newWrite("stop-agent")),
        );
      // Deleting the agent also deletes its own webhook.
      await step("delete agent", () => sent.agents.delete(agentId));
    }
    await verify();
    if (!process.exitCode) saveState({ webhooks: {}, mcpToken: undefined });
  },
});
