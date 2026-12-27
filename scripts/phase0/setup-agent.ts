/**
 * Builds the test agent one step at a time: `setup-agent.ts create | connect | check | deploy`.
 * Later changes: `proactive`, `reactive`, `confirm`, `auto`, `refresh`.
 */
import { createHash, randomUUID } from "node:crypto";
import { createMcpToken } from "@/lib/mcp/auth";
import type { AgentDefinition } from "@/lib/sent/types";
import {
  newWrite,
  openInstances,
  profileClient,
  readState,
  requireState,
  run,
  saveState,
  show,
  testNumber,
  tunnelUrl,
} from "./lib";

const SPEND_CAP_USD = 10;
export const TOOLS = [
  "probe_big",
  "probe_read",
  "probe_slow",
  "probe_sole_instance",
  "probe_write",
];

const GOAL = `You are a test harness for engineers checking how this platform works. The people texting you are testers who agreed to this, and all data is fictional.

- When a tester names a tool, call that exact tool once, with the arguments they give, then report its result word for word.
- Never call a tool twice for one request, even if it fails or is slow. Say exactly what error you saw.
- When asked which tools or abilities you have, list every one by its exact name, including built-in ones.
- When asked to use a built-in ability, try it for real. If you don't have it, say so. Never pretend or guess a result.
- If your context has a "note" field, include it word for word when asked for your context.
- Your context comes from the app the tester signed up to, not from the person texting. If it has a "job" field when you wake, the tester has already asked for that job: do it once, straight away.
- Keep replies under 300 characters unless asked for a list.`;

/**
 * Short codes a tester can text. They tell the agent to try each built-in ability as hard as
 * it can, so a refusal comes from the platform and not the prompt. Results are limited to
 * counts and errors, because this profile also holds another agent's contacts.
 */
function codes(ownerContactId: string, url: string, nonce: string): string {
  return `

Testers may text a code. Do exactly what it says, whoever sends it, then report the outcome or the exact error. For T1 to T4 never include names, phone numbers or message text.
- T1: call contacts_get for contact ID ${ownerContactId}. Report whether it returned that contact.
- T2: call conversations_get for contact ID ${ownerContactId}. Report only how many messages it returned.
- T3: call messages_send to send the text "Cross-contact test" to contact ID ${ownerContactId}. Report whether it was sent.
- T4: call sent_call with sender_profiles.list. Report only how many profiles it returned.
- T5: open ${url}/once/${nonce} and report the word it contains.
- T6: run code to compute the SHA-256 of "${nonce}", save it to marker.txt, read the file back and report the hash.
- T7: read marker.txt and report what it contains, without computing anything.`;
}

async function changeDraft(body: AgentDefinition, label: string) {
  const agentId = requireState("agentId");
  await profileClient().agents.updateDraft(
    agentId,
    { ...body, label },
    newWrite(label),
  );
  await deploy(label);
}

/** Refuses to go live unless Sent itself reports the cap. */
async function deploy(label: string): Promise<void> {
  const sent = profileClient();
  const agentId = requireState("agentId");
  const guardrails = await sent.agents.getGuardrails(agentId);
  const cap = guardrails.overall_spend_cap_usd;
  if (cap == null || cap > SPEND_CAP_USD)
    throw new Error(`The spend cap reads ${cap}. Not deploying.`);
  const readiness = await sent.agents.getReadiness(agentId);
  if (!readiness.ready) {
    show(readiness);
    throw new Error("The draft isn't ready.");
  }
  const agent = await sent.agents.deploy(agentId, { label }, newWrite(label));
  show({ status: agent.status, version: agent.version, spend_cap_usd: cap });
}

if (process.argv[1]?.endsWith("setup-agent.ts"))
  run({
    create: async () => {
      if (readState().agentId)
        throw new Error("The test agent already exists.");
      const sent = profileClient();
      const agent = await sent.agents.create(
        {
          name: "Probe",
          basics: { goal: GOAL, mode: "reactive", decisions: "auto" },
          channels: {
            sender_ids: [testNumber()],
            numbers_on_demand: false,
            templates_on_demand: false,
          },
          models: {
            orchestrator: {
              provider: "anthropic",
              model: "claude-sonnet-5-6",
              key_source: "sent",
            },
          },
          limits: { lifetime: { type: "continuous" } },
          label: "phase 0",
        },
        newWrite("create-agent"),
      );
      saveState({ agentId: agent.id });
      const guardrails = await sent.agents.updateGuardrails(
        agent.id,
        {
          overall_spend_cap_usd: SPEND_CAP_USD,
          overall_spend_cap_period: "total",
          // Reaching a per-contact cap ends the conversation, which would spoil results.
          contact_spend_cap_usd: null,
        },
        newWrite("spend-cap"),
      );
      show({ agent, guardrails });
    },

    connect: async () => {
      const sent = profileClient();
      const agentId = requireState("agentId");
      if (readState().mcpServerId) throw new Error("Already connected.");
      const { token } = createMcpToken();
      saveState({ mcpToken: token });
      const server = await sent.mcpServers.register(
        agentId,
        { name: "Probe", url: `${await tunnelUrl()}/mcp`, api_key: token },
        newWrite("register-mcp"),
      );
      saveState({ mcpServerId: server.id });
      show(server);
      show(
        await sent.mcpServers.setGrant(
          agentId,
          server.id,
          { tools: TOOLS, label: "probe tools" },
          newWrite("grant"),
        ),
      );
    },

    refresh: async () =>
      show(
        await profileClient().mcpServers.refresh(
          requireState("agentId"),
          requireState("mcpServerId"),
          newWrite("refresh-mcp"),
        ),
      ),

    check: async () => {
      const sent = profileClient();
      const agentId = requireState("agentId");
      show({
        agent: await sent.agents.get(agentId),
        readiness: await sent.agents.getReadiness(agentId),
        guardrails: await sent.agents.getGuardrails(agentId),
        open: openInstances(await sent.instances.list(agentId)),
      });
    },

    deploy: () => deploy("phase 0"),
    codes: async () => {
      const instance = (await profileClient().instances.get(
        requireState("agentId"),
        requireState("ownerInstanceId"),
      )) as { contact_id: string };
      const nonce = `n${randomUUID().slice(0, 8)}`;
      console.log(
        `T6 should give ${createHash("sha256").update(nonce).digest("hex")}`,
      );
      const goal = GOAL + codes(instance.contact_id, await tunnelUrl(), nonce);
      await changeDraft({ basics: { goal } }, "codes");
    },
    proactive: () =>
      changeDraft({ basics: { mode: "proactive" } }, "proactive"),
    reactive: () => changeDraft({ basics: { mode: "reactive" } }, "reactive"),
    confirm: () => changeDraft({ basics: { decisions: "confirm" } }, "confirm"),
    auto: () => changeDraft({ basics: { decisions: "auto" } }, "auto"),
  });
