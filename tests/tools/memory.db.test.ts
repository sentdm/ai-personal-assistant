import { expect, it } from "vitest";
import { connectionById } from "@/lib/mcp/connections";
import { requestWake } from "@/lib/wakes";
import { setUpWorld, type Person } from "../support/world";

const world = setUpWorld();

async function maya() {
  const person = await world.addPerson({ name: "Maya" });
  await person.text("Hi");
  return person;
}
/** What the agent on Sent has in front of it. */
const context = (person: Person) =>
  world.stub.instances(person.sentAgentId)[0]!.context;

it("finds memories by any word and shows journal days", async () => {
  const person = await maya();
  await person.call("memory_save", { text: "She likes ramen." });
  await person.call("memory_save", {
    text: "Chose the blue sofa.",
    kind: "journal",
  });
  const { text } = await person.call("memory_search", {
    query: "what food does she like",
  });
  expect(text).toMatch(/^- She likes ramen\. \(id [\w-]+\)$/);
  expect((await person.call("memory_search")).text).toContain(
    "- 2026-12-29: Chose the blue sofa.",
  );
});

it("takes a forgotten memory out of the agent's context too", async () => {
  const person = await maya();
  await person.call("memory_save", { text: "Her PIN is 4417." });
  await person.call("memory_save", { text: "She likes ramen." });
  await world.settle();
  expect(context(person).recent_memory).toEqual([
    expect.any(String),
    expect.any(String),
  ]);
  const found = await person.call("memory_search", { query: "PIN" });
  const id = /\(id ([\w-]+)\)/.exec(found.text)![1]!;
  await person.call("memory_forget", { id });
  await world.settle();
  expect(context(person).recent_memory).toEqual(["She likes ramen."]);
});

it("keeps the current job when the context changes under it", async () => {
  const person = await maya();
  const connection = (await connectionById(world.app.db, person.connectionId))!;
  await world.app.db.tenant(person.tenantId, (tx) =>
    requestWake(tx, connection, { instruction: "Do this.", now: world.now }),
  );
  await world.settle();
  await person.call("memory_save", { text: "She likes ramen." });
  await world.settle();
  expect(context(person)).toMatchObject({
    recent_memory: ["She likes ramen."],
    job: { instruction: "Do this." },
  });
  world.pass(60_000);
  await world.settle();
  await person.call("memory_save", { text: "She has a dog." });
  await world.settle();
  expect(context(person)).not.toHaveProperty("job");
});

it("stays under Sent's 16 KB in any language, and keeps the job", async () => {
  const person = await maya();
  const { admin } = world.database;
  await admin.query(
    `insert into memories (tenant_id, kind, text)
     select $1, 'fact', repeat('我喜欢拉面', 60) from generate_series(1, 50)`,
    [person.tenantId],
  );
  const connection = (await connectionById(world.app.db, person.connectionId))!;
  const instruction = "提醒".repeat(1_000);
  await world.app.db.tenant(person.tenantId, (tx) =>
    requestWake(tx, connection, { instruction, now: world.now }),
  );
  await world.settle();
  const sent = context(person);
  expect(Buffer.byteLength(JSON.stringify(sent))).toBeLessThan(16_000);
  expect(sent).toMatchObject({ job: { instruction } });
  expect((sent.recent_memory as string[]).length).toBeGreaterThan(3);
});
