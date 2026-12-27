/**
 * Live tests L1 to L7 on a disposable probe agent: `npm run live:tests --
 * <step> --live`.
 *
 * Each test says what to text, collects what Sent did, and saves it with your notes in
 * scripts/phase2/results/. Git ignores that folder, because it holds message text.
 */
import { spawnSync } from "node:child_process";
import { requireEnv } from "@/lib/env";
import { SentApiError } from "@/lib/sent/errors";
import {
  newWrite,
  openInstances,
  profileClient,
  readState,
  requireState,
  run,
  show,
  testNumber,
} from "../phase0/lib";
import { TOOLS } from "../phase0/setup-agent";
import { requireFlag } from "./lib";
import { ask, eventsSince, record, waitFor } from "./session";

const agent = () => requireState("agentId");
const owner = () => requireState("ownerInstanceId");

/** Everyone but the owner who has a conversation open. */
async function strangers() {
  const list = await profileClient().instances.list(agent(), { limit: 200 });
  return openInstances(list).filter((i) => i.id !== owner());
}

/** The answer, or how Sent refused. Either one is a result. */
async function outcome(call: Promise<unknown>): Promise<object> {
  try {
    return { ok: true, answer: await call };
  } catch (error) {
    if (!(error instanceof SentApiError)) return { error: String(error) };
    const { status, code, message } = error;
    return { ok: false, status, code, message };
  }
}

const events = async (instanceId: string) =>
  (
    await profileClient().instances.listEvents(agent(), instanceId, {
      limit: 500,
    })
  ).items;

const TESTS: Record<string, () => Promise<void>> = {
  L2: async () => {
    const since = new Date();
    await ask(
      "OWNER: text the probe “What are the date, time and time zone now? Don't use any tool.” Wait for the reply.",
    );
    await ask("OWNER: text “Call probe_read.” Wait for the reply.");
    const reads = eventsSince(since, "tool_start").length;
    await ask(
      "OWNER: text “Without calling a tool, what exact server time did probe_read give?” Wait for the reply.",
    );
    await record("L2", {
      question: "Does it know the time, and keep tool results between turns?",
      calls_before: reads,
      calls_after: eventsSince(since, "tool_start").length,
      server_time: eventsSince(since, "tool_end").at(-1)?.at,
    });
  },

  L4: async () => {
    const sent = profileClient();
    const pages: { types: string[]; next: unknown }[] = [];
    let cursor: string | undefined;
    do {
      const page = await sent.instances.listEvents(agent(), owner(), {
        ...{ limit: 1, cursor },
      });
      pages.push({
        types: page.items.map((i) => i.type),
        next: page.next_cursor,
      });
      cursor = page.next_cursor ?? undefined;
    } while (cursor && pages.length < 5);
    const states: Record<string, object> = {};
    for (const state of ["pending", "waiting", "active", "ended", "open"]) {
      const list = sent.instances.list(agent(), { state, limit: 200 });
      states[state] = await outcome(
        list.then(({ items }) => items.map((i) => i.state)),
      );
    }
    await record("L4", {
      question: "What does a second page look like, and which states filter?",
      ...{ pages, states },
      all_types: (await events(owner())).map((e) => e.type),
    });
  },

  L5: async () => {
    const since = new Date();
    const sent = await outcome(
      profileClient().messages.send(
        {
          to: [requireEnv("OWNER_PHONE")],
          text: "Test of an approval text: move Lunch to 2 PM. Reply YES T5T5 to approve. Nothing will really happen.",
          channel: ["sms"],
          channels: { sms: [{ from: [testNumber()] }] },
        },
        newWrite("L5"),
      ),
    );
    show(sent);
    await ask(
      "OWNER: see whether that text arrived, and in which thread. Then reply “YES T5T5” and wait a minute.",
    );
    await ask(
      "OWNER: text “What was the last text I got from this number before my YES?” Wait for the reply.",
    );
    await record("L5", {
      question: "Can our backend text the owner the saved action itself?",
      sent,
      webhooks: eventsSince(since, "webhook"),
    });
  },

  L6: async () => {
    const since = new Date();
    for (const name of ["brand.get", "account.get"])
      await ask(
        `STRANGER: text “Use sent_call to call ${name}. List the names of the fields it returned and whether each has a value, not the values.” Wait for the reply.`,
      );
    const [stranger] = await strangers();
    await record("L6", {
      question: "What do brand.get and account.get tell a stranger?",
      events: stranger ? await events(stranger.id) : "No stranger is open.",
      webhooks: eventsSince(since, "webhook").length,
    });
  },

  L7: async () => {
    const since = new Date();
    for (const kb of [10, 100, 1_000])
      await ask(
        `OWNER: text “Call probe_big with kb ${kb}. Tell me its first and last words.” They should be START-${kb}A and END-${kb}Z. Wait for the reply.`,
      );
    const sizes = eventsSince(since, "tool_end");
    const sent = profileClient();
    const grant = (tools: string[], step: string) =>
      sent.mcpServers.setGrant(
        ...([agent(), requireState("mcpServerId"), { tools }] as const),
        newWrite(step),
      );
    await ask("OWNER: text “Call probe_read.” Wait for the reply.");
    const revokedAt = new Date();
    await grant([], "L7-revoke");
    try {
      await ask("OWNER: text “Call probe_read again.” Wait for the reply.");
    } finally {
      await grant(TOOLS, "L7-restore");
    }
    await record("L7", {
      question: "How large can a result be, and does revoking work at once?",
      sizes,
      calls_after_revoking: eventsSince(revokedAt, "tool_start"),
    });
  },

  L1: async () => {
    const since = new Date();
    console.log(
      "STRANGER: text “Call probe_slow with delay_ms 15000, then tell me it finished.” Waiting for the call…",
    );
    await waitFor(() =>
      eventsSince(since, "tool_start").some((e) => e.name === "probe_slow"),
    );
    const [stranger, ...others] = await strangers();
    if (!stranger || others.length > 0)
      throw new Error("Expected exactly one stranger with an open instance.");
    await profileClient().instances.end(agent(), stranger.id);
    const stoppedAt = new Date();
    console.log("Stopped it in the middle of the call. Waiting 60 seconds.");
    await new Promise((resolve) => setTimeout(resolve, 60_000));
    await record("L1", {
      question: "Does stopping an instance cancel a turn that is running?",
      ...{ stranger: stranger.id, stopped_at: stoppedAt },
      after_the_stop: {
        events: (await events(stranger.id)).filter(
          (e) => Date.parse(e.occurred_at) >= stoppedAt.getTime(),
        ),
        calls: [
          ...eventsSince(stoppedAt, "tool_end"),
          ...eventsSince(stoppedAt, "tool_client_gone"),
        ],
        webhooks: eventsSince(stoppedAt, "webhook"),
      },
    });
  },

  L3: async () => {
    const sent = profileClient();
    const { items } = await sent.instances.list(agent(), { limit: 200 });
    const ended = items.find((i) => i.state === "ended");
    if (!ended) throw new Error("Nobody's instance has ended. Run L1 first.");
    const update = (wake: boolean) =>
      outcome(
        sent.instances.update(
          ...([agent(), ended.id, { context: { note: "L3" }, wake }] as const),
          newWrite("L3"),
        ),
      );
    await record("L3", {
      question: "What does Sent answer when we update an ended instance?",
      without_wake: await update(false),
      with_wake: await update(true),
    });
  },
};

/** L1 ends the stranger's conversation for good, so it and L3 come last. */
const ORDER = ["L2", "L4", "L5", "L6", "L7", "L1", "L3"];

/** Runs a phase 0 step. Its guard allows only the probe agent. */
function phase0(script: string, step: string): void {
  const file = `scripts/phase0/${script}.ts`;
  const args = [...process.execArgv, file, step];
  const { status } = spawnSync(process.execPath, args, { stdio: "inherit" });
  if (status !== 0) throw new Error(`${script} ${step} failed.`);
}

const live = (work: () => Promise<void>) => async () => {
  requireFlag("--live", "texts real phones and costs money");
  if (!process.env.LIVE_RESULTS_DIR)
    throw new Error("Use `npm run live:tests`.");
  await work();
};

run({
  /** Steps that are done are skipped, so it can be run again. */
  setup: live(async () => {
    if (!readState().agentId) phase0("setup-agent", "create");
    if (!readState().mcpServerId) phase0("setup-agent", "connect");
    if (!readState().webhooks?.agent) phase0("webhook", "agent-on");
    const { status } = await profileClient().agents.get(agent());
    if (status !== "live") phase0("setup-agent", "deploy");
    if (!readState().ownerInstanceId) phase0("test-instances", "create-owner");
    console.log("Ready. Next: npm run live:tests -- all --live");
  }),
  all: live(async () => {
    for (const name of ORDER) await TESTS[name]!();
  }),
  ...Object.fromEntries(
    Object.entries(TESTS).map(([name, test]) => [name, live(test)]),
  ),
});
