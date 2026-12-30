import { beforeEach, expect, it, vi } from "vitest";
import {
  countUpgraded,
  createAgentRelease,
  currentRelease,
  rollbackRelease,
  rolloutRelease,
  type ReleaseDefinition,
} from "@/lib/provisioning/upgrades";
import { loadAgentDefinition } from "@/lib/provisioning/agent-definition";
import type { AgentDefinition } from "@/lib/sent/types";
import { TOOLS } from "@/lib/tools";
import { setUpWorld, type Person } from "../support/world";

const world = setUpWorld();
const ALL_TOOLS = [...TOOLS.keys()].sort();

/** What agents were set up with. */
const v1 = {
  basics: { goal: "The v1 goal." },
  models: {
    orchestrator: { provider: "openai", model: "older", key_source: "sent" },
  },
  skills: [
    {
      ...{ id: "s1", name: "Calendar", description: "Anything about time." },
      markdown: "Check the calendar first.",
    },
  ],
} satisfies AgentDefinition;

const v2 = (change: Partial<ReleaseDefinition> = {}): ReleaseDefinition => ({
  basics: { goal: "The v2 goal.", mode: "reactive", decisions: "auto" },
  skills: [{ id: "s2", name: "Other", markdown: "Something else." }],
  models: { orchestrator: { provider: "anthropic", model: "newer" } },
  tools: ALL_TOOLS,
  ...change,
});

let tags = 0;
const release = async (definition = v2()) =>
  (
    await createAgentRelease(world.app.db, {
      ...{ versionTag: `test-${tags++}`, definition },
    })
  ).id;

const addPerson = (name: string) => world.addPerson({ name, definition: v1 });

/** What the agent really runs, which a read of the agent itself doesn't show. */
async function running({ sent, sentAgentId }: Person) {
  const { version, status } = await sent.agents.get(sentAgentId);
  const config = await sent.agents.getVersion(sentAgentId, version!.number);
  return {
    ...{ status, version: version!.number },
    goal: config.basics?.goal,
    skills: config.skills?.map((s) => s.name),
    model: config.models?.orchestrator?.model,
    tools: config.connected_mcp_servers?.[0]?.tools,
  };
}

/** The tools it was granted, as an agent from before a tool existed. */
const grantOnly = async ({ sent, sentAgentId }: Person, tools: string[]) => {
  const { connected_mcp_servers } = await sent.agents.get(sentAgentId);
  await sent.mcpServers.setGrant(
    sentAgentId,
    connected_mcp_servers![0]!.server_id,
    { tools },
    { idempotencyKey: `grant-${sentAgentId}` },
  );
};

// Each test releases to its own agents only.
beforeEach(() =>
  world.database.admin.query("update agents set status = 'disabled'"),
);

it("gives an agent the new goal, skills, model and tools in one version", async () => {
  const person = await addPerson("Alpha");
  await grantOnly(person, ["memory_save"]);
  await person.text("Hi");
  const before = await running(person);
  expect(before).toMatchObject({ model: "older", tools: ["memory_save"] });
  expect((await person.call("reminder_list")).isError).toBe(false);

  const id = await release();
  expect(await rolloutRelease(world.app, id)).toEqual({
    ...{ done: [person.connectionId], failed: [] },
  });
  expect(await running(person)).toEqual({
    ...{ status: "live", version: before.version + 1 },
    ...{ goal: "The v2 goal.", skills: ["Other"], model: "newer" },
    tools: ALL_TOOLS,
  });
  // The new version really may call the tools it didn't have.
  const answers: boolean[] = [];
  await person.text("What's coming up?", async (turn) => {
    answers.push((await turn.call("reminder_list")).isError);
    await turn.say("Nothing.");
  });
  expect(answers).toEqual([false]);

  expect(await rollbackRelease(world.app, id)).toMatchObject({ failed: [] });
  expect(await running(person)).toEqual({
    ...before,
    version: before.version + 2,
  });
});

it("starts with a few, then carries on with the rest", async () => {
  const people = [
    await addPerson("Alpha"),
    await addPerson("Beta"),
    await addPerson("Gamma"),
  ];
  const id = await release();
  const goals = async () =>
    (await Promise.all(people.map(running))).map((r) => r.goal);
  await rolloutRelease(world.app, id, { canary: 1 });
  await rolloutRelease(world.app, id, { canary: 1 });
  expect(await goals()).toEqual([
    ...["The v2 goal.", "The v1 goal.", "The v1 goal."],
  ]);
  expect(await countUpgraded(world.app.db, id)).toEqual({
    ...{ upgraded: 1, agents: 3 },
  });
  expect((await rolloutRelease(world.app, id)).done).toHaveLength(2);
  expect(await goals()).toEqual(Array(3).fill("The v2 goal."));

  await rollbackRelease(world.app, id);
  expect(await goals()).toEqual(Array(3).fill("The v1 goal."));
  await expect(rolloutRelease(world.app, id)).rejects.toThrow(/rolled back/);
});

it("goes back to what ran before the first try, after a lost answer", async () => {
  const person = await addPerson("Delta");
  const id = await release();
  const deploy = vi
    .spyOn(person.sent.agents, "deploy")
    .mockImplementationOnce(async (...args) => {
      deploy.mockRestore();
      await person.sent.agents.deploy(...args);
      throw new Error("connection lost");
    });
  expect((await rolloutRelease(world.app, id)).failed).toEqual([
    { agentId: person.connectionId, why: "It failed: Error." },
  ]);
  const { version } = await running(person);
  // It already runs the release, so nothing is deployed again.
  expect((await rolloutRelease(world.app, id)).done).toHaveLength(1);
  expect((await running(person)).version).toBe(version);
  await rollbackRelease(world.app, id);
  expect((await running(person)).goal).toBe("The v1 goal.");
});

it("leaves a paused agent paused", async () => {
  const person = await addPerson("Echo");
  world.stub.pause(person.sentAgentId);
  const id = await release();
  expect((await rolloutRelease(world.app, id)).failed).toEqual([
    { agentId: person.connectionId, why: "The agent is paused, not live." },
  ]);
  expect(await running(person)).toMatchObject({
    ...{ status: "paused", goal: "The v1 goal." },
  });
});

it("changes nothing when Sent lists other tools, or holds another draft", async () => {
  const person = await addPerson("Foxtrot");
  const other = await release(v2({ tools: ["not_deployed_yet"] }));
  expect((await rolloutRelease(world.app, other)).failed).toMatchObject([
    { why: "Sent lists other tools than the release has." },
  ]);

  const { agents } = person.sent;
  const getDraft = agents.getDraft.bind(agents);
  const spy = vi.spyOn(agents, "getDraft").mockImplementation(async (id) => ({
    ...(await getDraft(id)),
    models: null,
  }));
  expect((await rolloutRelease(world.app, await release())).failed).toEqual([
    { agentId: person.connectionId, why: "The draft has the wrong model." },
  ]);
  spy.mockRestore();
  expect((await running(person)).goal).toBe("The v1 goal.");
});

it("releases what signup gives a new agent, under one tag for one content", async () => {
  expect(await currentRelease(world.app)).toBeUndefined();
  await addPerson("Golf");
  const definition = (await currentRelease(world.app))!;
  expect(definition).toEqual({
    ...{ ...loadAgentDefinition(TOOLS), tools: ALL_TOOLS, calls: true },
  });
  const input = { versionTag: "one-tag", definition };
  const first = await createAgentRelease(world.app.db, input);
  expect(await createAgentRelease(world.app.db, input)).toEqual(first);
  await expect(
    createAgentRelease(world.app.db, { ...input, definition: v2() }),
  ).rejects.toThrow(/Choose a new tag/);
});

it("turns calls on for an agent from before they existed, and off again in a rollback", async () => {
  const person = await addPerson("Golf");
  const { models } = loadAgentDefinition(TOOLS);
  const { sent, sentAgentId } = person;
  const picksUp = () => {
    const call = world.stub.receiveCall(sentAgentId, person.phone);
    call?.hangUp();
    return call !== undefined;
  };
  const voice = async () => {
    const { version } = await sent.agents.get(sentAgentId);
    const config = await sent.agents.getVersion(sentAgentId, version!.number);
    return config.models?.voice?.model;
  };
  expect(picksUp()).toBe(false);

  const id = await release(v2({ models, calls: true }));
  expect(await rolloutRelease(world.app, id)).toMatchObject({ failed: [] });
  expect(picksUp()).toBe(true);
  expect(await voice()).toBe(models.voice.model);

  expect(await rollbackRelease(world.app, id)).toMatchObject({ failed: [] });
  expect(picksUp()).toBe(false);
  expect(await running(person)).toMatchObject({ goal: "The v1 goal." });
});

it("turns calls on even when nothing else is new", async () => {
  const person = await addPerson("Hotel");
  const same = v2();
  await rolloutRelease(world.app, await release(same));
  const id = await release({ ...same, calls: true });
  expect(await rolloutRelease(world.app, id)).toMatchObject({ failed: [] });
  expect(await running(person)).toMatchObject({ goal: "The v2 goal." });
  expect(
    world.stub.receiveCall(person.sentAgentId, person.phone),
  ).toBeDefined();
});
