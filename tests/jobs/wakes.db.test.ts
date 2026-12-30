import { expect, it, vi } from "vitest";
import type { Turn } from "../../dev/sent-stub/stub";
import { connectionById } from "@/lib/mcp/connections";
import { requestWake } from "@/lib/wakes";
import { setUpWorld, type Person } from "../support/world";

const world = setUpWorld();

async function maya() {
  const person = await world.addPerson({ name: "Maya" });
  await person.text("Hi");
  return person;
}

async function wake(person: Person, instruction = "Say good morning.") {
  const connection = (await connectionById(world.app.db, person.connectionId))!;
  await world.app.db.tenant(person.tenantId, (tx) =>
    requestWake(tx, connection, { instruction, now: world.now }),
  );
  await world.settle();
}

async function wakeRow(person: Person) {
  const { rows } = await world.database.admin.query(
    "select status, attempts, reason, turn_id from wakes where tenant_id = $1",
    [person.tenantId],
  );
  expect(rows).toHaveLength(1);
  return rows[0] as Record<string, unknown>;
}

/** Every wake of this person, oldest first. */
async function wakeRows(person: Person) {
  const { rows } = await world.database.admin.query(
    `select instruction, status, attempts, reason, turn_id from wakes
     where tenant_id = $1 order by created_at, instruction`,
    [person.tenantId],
  );
  return rows as Record<string, unknown>[];
}

async function requestTwo(person: Person) {
  const connection = (await connectionById(world.app.db, person.connectionId))!;
  await world.app.db.tenant(person.tenantId, async (tx) => {
    const { now } = world;
    await requestWake(tx, connection, { instruction: "First.", now });
    const later = new Date(now.getTime() + 1);
    await requestWake(tx, connection, { instruction: "Second.", now: later });
  });
  world.pass(1);
}

async function checkTime() {
  world.pass(60_000);
  await world.settle();
}

it("gives the agent the job and its memory, and records the turn", async () => {
  const person = await maya();
  await person.call("memory_save", { text: "She likes ramen." });
  const seen: Turn[] = [];
  world.nextTurn(async (turn) => {
    seen.push(turn);
    await turn.say("Good morning!");
  });
  await wake(person);
  expect(seen[0]).toMatchObject({
    cause: "context_updated",
    context: {
      owner_name: "Maya",
      recent_memory: ["She likes ramen."],
      job: { instruction: "Say good morning." },
    },
  });
  await checkTime();
  expect(await wakeRow(person)).toMatchObject({
    status: "messaged",
    attempts: 1,
    turn_id: expect.any(String),
  });
});

it("tries once more when the turn sends nothing, then records why", async () => {
  const person = await maya();
  world.nextTurn(async () => {});
  await wake(person);
  world.nextTurn(async () => {});
  await checkTime();
  await checkTime();
  expect(await wakeRow(person)).toMatchObject({
    status: "silent",
    attempts: 2,
    reason: "to_wait",
  });
});

it("tries again when Sent accepted the wake but no turn ran", async () => {
  const person = await maya();
  world.stub.faults.missWakes = 1;
  await wake(person);
  const before = world.stub.outbox.length;
  await checkTime();
  expect(world.stub.outbox.length).toBe(before + 1);
  await checkTime();
  expect(await wakeRow(person)).toMatchObject({
    status: "messaged",
    attempts: 2,
  });
});

it("sends nothing after access ends", async () => {
  const person = await maya();
  const before = world.stub.outbox.length;
  const connection = (await connectionById(world.app.db, person.connectionId))!;
  await world.database.admin.query(
    "update tenants set status = 'revoked' where id = $1",
    [person.tenantId],
  );
  await world.app.db.tenant(person.tenantId, (tx) =>
    requestWake(tx, connection, { instruction: "Hello?", now: world.now }),
  );
  await world.settle();
  expect(world.stub.outbox.length).toBe(before);
});

it("opens a new conversation when the owner's has ended, and wakes the agent there", async () => {
  const person = await maya();
  const [first] = world.stub.instances(person.sentAgentId);
  world.stub.endConversation(person.sentAgentId, first!.id, "goal_reached");
  await wake(person);
  await checkTime();
  expect(await wakeRow(person)).toMatchObject({
    status: "messaged",
    attempts: 1,
  });
  const [, second, ...more] = world.stub.instances(person.sentAgentId);
  expect(more).toEqual([]);
  expect(second!.state).toBe("waiting");
  // The owner check has to know the new one, or every tool would refuse.
  expect((await person.call("reminder_list")).isError).toBe(false);
});

it("credits a turn whose conversation ended right after it", async () => {
  const person = await maya();
  const [first] = world.stub.instances(person.sentAgentId);
  // The conversation has to be old enough to be reopened at once.
  world.pass(11 * 60_000);
  await wake(person);
  world.stub.endConversation(person.sentAgentId, first!.id, "goal_reached");
  await world.settle();
  expect(world.stub.instances(person.sentAgentId)).toHaveLength(2);
  const before = world.stub.outbox.length;
  await checkTime();
  expect(await wakeRow(person)).toMatchObject({
    status: "messaged",
    attempts: 1,
  });
  expect(world.stub.outbox.length).toBe(before);
});

it("doesn't wake or reopen for an owner who opted out", async () => {
  const person = await maya();
  await person.text("Stop ");
  const before = world.stub.outbox.length;
  await wake(person);
  expect(await wakeRow(person)).toMatchObject({
    status: "failed",
    reason: "opted_out",
  });
  expect(world.stub.outbox.length).toBe(before);
  expect(world.stub.instances(person.sentAgentId)).toHaveLength(1);
});

it("wakes for one job at a time, and credits each turn once", async () => {
  const person = await maya();
  const jobs: unknown[] = [];
  const silent = async (turn: Turn) => {
    jobs.push((turn.context.job as { instruction: string }).instruction);
  };
  world.nextTurn(async (turn) => {
    await silent(turn);
    await turn.say("Did the first.");
  });
  world.nextTurn(silent);
  world.nextTurn(silent);
  await requestTwo(person);
  await world.settle();
  expect(jobs).toEqual(["First."]);

  for (let i = 0; i < 14; i++) {
    world.pass(10_000);
    await world.settle();
  }
  expect(jobs).toEqual(["First.", "Second.", "Second."]);
  expect(await wakeRows(person)).toMatchObject([
    { instruction: "First.", status: "messaged", attempts: 1 },
    { instruction: "Second.", status: "silent", attempts: 2 },
  ]);
});

it("ends a wake when access ends, so it can't hold up later ones", async () => {
  const person = await maya();
  world.nextTurn(async () => {});
  await requestTwo(person);
  await world.settle();
  const setStatus = (status: string) =>
    world.database.admin.query("update tenants set status = $1 where id = $2", [
      status,
      person.tenantId,
    ]);
  await setStatus("revoked");
  await checkTime();
  await setStatus("active");
  await wake(person, "Third.");
  await checkTime();
  expect(await wakeRows(person)).toMatchObject([
    { status: "failed", reason: "access_ended" },
    { status: "failed", reason: "access_ended" },
    { instruction: "Third.", status: "messaged" },
  ]);
});

it("wakes the agent once when Sent's answer is lost", async () => {
  const person = await maya();
  const { instances } = person.sent;
  const update = instances.update.bind(instances);
  const spy = vi.spyOn(instances, "update").mockImplementationOnce((async (
    ...args: Parameters<typeof update>
  ) => {
    await update(...args);
    throw new Error("connection lost");
  }) as typeof update);
  const before = world.stub.outbox.length;
  await wake(person);
  world.pass(5_000);
  await world.settle();
  await checkTime();
  expect(spy).toHaveBeenCalledTimes(2);
  spy.mockRestore();
  expect(world.stub.outbox.length).toBe(before + 1);
  expect(await wakeRow(person)).toMatchObject({
    status: "messaged",
    attempts: 1,
  });
});

it("finds the turn at the end of a long event log, without rereading it all", async () => {
  const person = await maya();
  const { events } = world.stub.instances(person.sentAgentId)[0]!;
  for (let id = 0; id < 6_000; id++)
    events.push({
      id,
      type: "agent.decision_made",
      occurred_at: "2026-12-01T00:00:00Z",
      payload: { wake: "message_received", decision: "to_message" },
    });
  const spy = vi.spyOn(person.sent.instances, "listEvents");
  await wake(person);
  await checkTime();
  world.pass(1);
  await world.settle();
  expect(await wakeRow(person)).toMatchObject({ status: "messaged" });
  expect(spy.mock.calls.length).toBeGreaterThan(10);

  spy.mockClear();
  await wake(person, "Again.");
  await checkTime();
  expect(spy).toHaveBeenCalledTimes(1);
  spy.mockRestore();
  expect((await wakeRows(person)).map((w) => w.status)).toEqual([
    "messaged",
    "messaged",
  ]);
});

it("doesn't credit a wake with the turn that just ended the one before", async () => {
  const person = await maya();
  for (let i = 0; i < 3; i++) world.nextTurn(async () => {});
  await requestTwo(person);
  await world.settle();
  // The first wake's text goes out a second before we look.
  world.stub.instances(person.sentAgentId)[0]!.events.push({
    type: "agent.decision_made",
    occurred_at: new Date(world.now.getTime() + 9_000).toISOString(),
    payload: {
      wake: "context_updated",
      decision: "to_message",
      turn_id: "late",
    },
  });
  for (let i = 0; i < 14; i++) {
    world.pass(10_000);
    await world.settle();
  }
  expect(await wakeRows(person)).toMatchObject([
    { instruction: "First.", status: "messaged", turn_id: "late" },
    { instruction: "Second.", status: "silent" },
  ]);
});
