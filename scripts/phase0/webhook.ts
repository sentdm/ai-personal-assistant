/**
 * Turns the test webhooks on and off: `webhook.ts agent-on | org-on | org-off | status`.
 *
 * The agent webhook carries only the test agent's events. The organization webhook also
 * carries other profiles' events, which the server drops, so leave it on only while a test
 * needs it.
 */
import type { SentClient } from "@/lib/sent/client";
import type { CreateWebhookRequest } from "@/lib/sent/types";
import {
  newWrite,
  organizationClient,
  profileClient,
  readState,
  requireState,
  run,
  saveState,
  show,
  tunnelUrl,
} from "./lib";

async function create(
  source: "org" | "agent",
  client: SentClient,
  body: CreateWebhookRequest,
): Promise<void> {
  if (readState().webhooks?.[source])
    throw new Error(`The ${source} webhook already exists.`);
  const webhook = await client.webhooks.create(body, newWrite(source));
  saveState({
    webhooks: {
      ...readState().webhooks,
      [source]: { id: webhook.id, secret: webhook.signing_secret ?? undefined },
    },
  });
  show(webhook);
}

run({
  "agent-on": async () =>
    create("agent", profileClient(), {
      display_name: "Phase 0 test agent",
      endpoint_url: `${await tunnelUrl()}/webhooks/sent/agent`,
      event_types: ["agent", "message"],
      agent_id: requireState("agentId"),
    }),
  "org-on": async () =>
    create("org", organizationClient(), {
      display_name: "Phase 0 inheritance test",
      endpoint_url: `${await tunnelUrl()}/webhooks/sent`,
      event_types: ["agent", "message", "channel", "contact"],
      is_inheritable: true,
    }),
  "org-off": async () => {
    const { org, ...rest } = readState().webhooks ?? {};
    if (!org) throw new Error("The org webhook is already off.");
    await organizationClient().webhooks.delete(org.id);
    saveState({ webhooks: rest });
    console.log("Deleted the org webhook.");
  },
  status: async () => {
    const clients = { org: organizationClient(), profile: profileClient() };
    for (const [name, client] of Object.entries(clients)) {
      const { webhooks } = await client.webhooks.list();
      show({ seen_by: name, webhooks });
    }
  },
});
