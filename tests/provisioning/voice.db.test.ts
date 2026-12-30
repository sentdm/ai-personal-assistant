import { expect, it } from "vitest";
import { loadAgentDefinition } from "@/lib/provisioning/agent-definition";
import { teardownTenant } from "@/lib/provisioning/teardown";
import { callsReachAgent, turnOnCalls } from "@/lib/provisioning/voice";
import { newPhone, setUpWorld, type Person } from "../support/world";

const world = setUpWorld();
const { models } = loadAgentDefinition(world.app.tools);
const withVoice = () =>
  world.addPerson({ name: "Maya", definition: { models } });

const picksUp = ({ sentAgentId }: Person) => {
  const call = world.stub.receiveCall(sentAgentId, newPhone());
  call?.hangUp();
  return call !== undefined;
};

it("lets every new agent take calls soon after it is live", async () => {
  const person = await withVoice();
  // Texts don't wait for this.
  expect(picksUp(person)).toBe(false);
  expect(await person.text("Hi")).toEqual(["ok"]);
  expect(picksUp(person)).toBe(true);
});

it("doesn't promise calls while Sent still moves the number", async () => {
  const { sent } = await withVoice();
  expect(await callsReachAgent(sent)).toBe(false);
  await world.settle();
  expect(await callsReachAgent(sent)).toBe(false);
  world.stub.linesMoved = true;
  expect(await callsReachAgent(sent)).toBe(true);
});

it("limits what a call can cost", () => {
  expect(models.voice.call.max_call_seconds).toBeLessThanOrEqual(900);
  expect(models.voice.call.tools).toEqual(["hangup"]);
});

it("changes nothing when it runs again", async () => {
  const person = await withVoice();
  await world.settle();
  const { version } = await person.sent.agents.get(person.sentAgentId);
  await turnOnCalls(person.sent, person.sentAgentId);
  const after = await person.sent.agents.get(person.sentAgentId);
  expect(after.version).toEqual(version);
});

it("gives a live agent its voice line, greeting and time limit", async () => {
  const { sent, sentAgentId } = await withVoice();
  const call = async () => {
    const { channels, version } = await sent.agents.get(sentAgentId);
    const running = await sent.agents.getVersion(sentAgentId, version!.number);
    return { senders: channels?.sender_ids, ...running.models?.voice };
  };
  // Sent leaves the settings out of a deploy while there is no line.
  expect(await call()).not.toMatchObject({ call: models.voice.call });
  await world.settle();
  const [line] = (await sent.channels.list()).voice!;
  const after = await call();
  expect(after).toMatchObject({ call: models.voice.call });
  expect(after.senders).toContain(line!.sender_id);
});

it("doesn't start a paused agent, and says that calls aren't on", async () => {
  const person = await withVoice();
  world.stub.pause(person.sentAgentId);
  await expect(turnOnCalls(person.sent, person.sentAgentId)).rejects.toThrow(
    "paused",
  );
  expect(
    world.stub.agents.find((a) => a.id === person.sentAgentId),
  ).toMatchObject({ status: "paused" });
});

it("stops taking calls when the owner deletes their account", async () => {
  const person = await withVoice();
  await world.settle();
  const { tenantId } = person;
  await teardownTenant(world.app, { tenantId });
  const { voice } = await person.sent.channels.list();
  expect(voice![0]).toMatchObject({ routes_to: "none", agent_id: null });
});
