/**
 * `npm run profiles:save-template -- --agent <id> --name <name> --live`: save an agent as the
 * organization's template. It deploys nothing and changes nothing on the agent.
 */
import { parseArgs } from "node:util";
import { withOperator } from "./lib";
import { saveTemplate } from "./pool";

const { values } = parseArgs({
  options: {
    agent: { type: "string" },
    name: { type: "string" },
    live: { type: "boolean", default: false },
  },
});

void withOperator(async (op) => {
  const { agent, name } = values;
  if (!agent || !name) throw new Error("Give --agent and --name.");
  if (!values.live)
    throw new Error("This saves a template on the real account. Add --live.");
  const id = await saveTemplate(op, { agentId: agent, name });
  console.log(`Saved. Set SENT_AGENT_TEMPLATE_ID=${id}`);
});
