import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { claim, enqueue, finish } from "@/lib/jobs/queue";
import { setUpWorld, type Person } from "../support/world";

const world = setUpWorld();

const queue = (person: Person, dedupeKey: string = randomUUID()) =>
  world.app.db.system((tx) =>
    enqueue(tx, {
      kind: "send_wake",
      tenantId: person.tenantId,
      payload: {
        connectionId: person.connectionId,
        wakeId: randomUUID(),
        attempt: 1,
      },
      runAt: world.now,
      dedupeKey,
    }),
  );
const take = () => claim(world.app.db, world.now);

it("gives each job to one worker", async () => {
  const person = await world.addPerson({ name: "Maya" });
  for (let i = 0; i < 5; i++) await queue(person);
  const taken = await Promise.all(Array.from({ length: 8 }, take));
  const ids = taken.flatMap((job) => (job ? [job.id] : []));
  expect(new Set(ids).size).toBe(5);
  expect(ids).toHaveLength(5);
  for (const job of taken) if (job) await finish(world.app.db, job, world.now);
});

it("keeps one job per key", async () => {
  const person = await world.addPerson({ name: "Maya" });
  await queue(person, "same");
  await queue(person, "same");
  const job = await take();
  expect(await take()).toBeUndefined();
  await finish(world.app.db, job!, world.now);
  await queue(person, "same");
  expect(await take()).toBeUndefined();
});

it("takes a job back from a worker that died, and waits longer after each failure", async () => {
  const person = await world.addPerson({ name: "Maya" });
  await queue(person);
  const first = await take();
  expect(await take()).toBeUndefined();
  world.pass(60_001);
  const second = await take();
  expect(second).toMatchObject({ id: first!.id, attempts: 2 });

  await finish(world.app.db, second!, world.now, {
    name: "Error",
    retry: true,
  });
  world.pass(9_999);
  expect(await take()).toBeUndefined();
  world.pass(1);
  expect((await take())!.attempts).toBe(3);
});
