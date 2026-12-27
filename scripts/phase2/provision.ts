/**
 * Set up the live user's agent on Sent: `npm run live:provision -- <step>`.
 *
 *   register --name <name> [--tz <zone>]   Save OWNER_PHONE as the user. Local only.
 *   check                                  Read everything and list what is missing.
 *   run --live                             Create, cap, connect and deploy. Resumes.
 *   status                                 What is done so far.
 */
import { parseArgs } from "node:util";
import { getEnv, requireEnv } from "@/lib/env";
import {
  findProvision,
  provisionAgent,
  registerUser,
  SPEND_CAP,
} from "../../dev/connect-agent";
import { loadAgentDefinition } from "../../dev/agent-definition";
import { KEY, requireFlag, withLiveApp } from "./lib";
import { problemsBeforeLive } from "./preflight";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    name: { type: "string" },
    tz: { type: "string", default: "America/New_York" },
    live: { type: "boolean" },
  },
});

void withLiveApp(async (app) => {
  const step = positionals[0];
  if (step === "register") {
    if (!values.name) throw new Error("Give --name.");
    // Throws on a time zone that doesn't exist.
    new Intl.DateTimeFormat("en-US", { timeZone: values.tz });
    const phone = requireEnv("OWNER_PHONE");
    await registerUser(
      app,
      { name: values.name, phone, timeZone: values.tz },
      KEY,
    );
    console.log("Registered. Next: npm run google:connect");
    return;
  }
  if (step === "status") {
    const row = await findProvision(app, KEY);
    console.log({
      registered: Boolean(row),
      agent: row?.sentAgentId ?? null,
      webhook: row?.webhookId ?? null,
      mcp_server: row?.mcpServerId ?? null,
      deployed_at: row?.deployedAt ?? null,
      finished_at: row?.finishedAt ?? null,
      // A step listed here may have happened. `run` looks before repeating it.
      unclear: Object.keys(row?.writeKeys ?? {}),
    });
    return;
  }
  if (step !== "check" && step !== "run")
    throw new Error("Choose one of: register, check, run, status.");

  const sender = requireEnv("LIVE_SENDER_NUMBER");
  const accountId = requireEnv("SENT_PROFILE_ID");
  const appUrl = new URL(requireEnv("APP_BASE_URL")).origin;
  const problems = await problemsBeforeLive(app, {
    ...{ key: KEY, appUrl, accountId, sender },
    testNumbers: getEnv().PHASE0_SENDER_NUMBERS ?? [],
  });
  if (problems.length > 0) throw new Error(problems.join("\n"));
  console.log("Ready.");
  if (step === "check") return;

  requireFlag("--live", "creates an agent that can text a real person");
  const { sentAgentId } = await provisionAgent(app, KEY, {
    ...{ appUrl, accountId },
    definition: {
      name: "Instinct",
      ...loadAgentDefinition(app.tools),
      channels: {
        sender_ids: [sender],
        numbers_on_demand: false,
        templates_on_demand: false,
      },
      // What phase 0 tested with.
      models: {
        orchestrator: {
          provider: "anthropic",
          model: "claude-sonnet-5-6",
          key_source: "sent",
        },
      },
      limits: { lifetime: { type: "continuous" } },
    },
  });
  console.log(
    `Live: agent ${sentAgentId}, capped at $${SPEND_CAP.overall_spend_cap_usd} ${SPEND_CAP.overall_spend_cap_period}.`,
  );
});
