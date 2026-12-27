import { expect, it } from "vitest";
import { setUpWorld, type Person } from "../support/world";

// The clock starts on Tuesday, December 29, 2026 at 10:00 AM in New York.
const world = setUpWorld();
const HOUR = 60 * 60_000;

async function maya() {
  const person = await world.addPerson({ name: "Maya", timeZone: "UTC" });
  await person.text("Hi");
  return person;
}

/** Local time some hours from now, on the hour and in UTC to keep the sums simple. */
const inHours = (hours: number) =>
  new Date(world.now.getTime() + hours * HOUR).toISOString().slice(0, 16);

const remind = (person: Person, args: object) =>
  person.call("reminder_create", { text: "Remind them to call Ana.", ...args });
const list = async (person: Person) =>
  (await person.call("reminder_list")).text;

/** The jobs the agent was woken with. */
async function wakesDuring(run: () => Promise<void>) {
  const { brain } = world.stub;
  const jobs: string[] = [];
  world.stub.brain = async (turn) => {
    const job = turn.context.job as { instruction: string } | undefined;
    if (turn.cause === "context_updated") jobs.push(job!.instruction);
    await turn.say("ok");
  };
  await run();
  world.stub.brain = brain;
  return jobs;
}

it("wakes the agent once, at the right time", async () => {
  const person = await maya();
  const made = await remind(person, { at: inHours(2) });
  expect(made.text).toMatch(/^Set for Tue, Dec 29, 5:00 PM \(id/);
  expect(await list(person)).toMatch(/^- Tue, Dec 29, 5:00 PM: Remind them/);

  const jobs = await wakesDuring(async () => {
    world.pass(2 * HOUR - 1);
    await world.settle();
    expect(world.stub.outbox.at(-1)?.text).toBe("ok");
    world.pass(1);
    await world.settle();
    world.pass(HOUR);
    await world.settle();
  });
  expect(jobs).toEqual([
    'The owner asked for this at Tue, Dec 29, 5:00 PM: "Remind them to call Ana." Do it now and text them once.',
  ]);
  expect(await list(person)).toBe("No reminders are set.");
});

it("repeats, and skips runs missed while the worker was down", async () => {
  const person = await maya();
  await remind(person, { cron: "0 * * * *" });
  const jobs = await wakesDuring(async () => {
    for (let i = 0; i < 2; i++) {
      world.pass(HOUR);
      await world.settle();
    }
    world.pass(5 * HOUR);
    await world.settle();
  });
  expect(jobs).toHaveLength(3);
  const left = await list(person);
  expect(left).toContain("and repeating (0 * * * *)");
  // The world is shared, so don't leave it running for the next test.
  const id = /\(id ([\w-]+)\)/.exec(left)![1]!;
  await person.call("reminder_cancel", { id });
});

it("doesn't fire once cancelled, or after access ends", async () => {
  const [person, revoked] = [await maya(), await maya()];
  const { text } = await remind(person, { at: inHours(1) });
  const id = /\(id ([\w-]+)\)/.exec(text)![1]!;
  await remind(revoked, { at: inHours(1) });
  expect((await person.call("reminder_cancel", { id })).text).toBe(
    "Cancelled: Remind them to call Ana.",
  );
  await world.database.admin.query(
    "update tenants set status = 'revoked' where id = $1",
    [revoked.tenantId],
  );
  const jobs = await wakesDuring(async () => {
    world.pass(2 * HOUR);
    await world.settle();
  });
  expect(jobs).toEqual([]);
});

it("refuses schedules that make no sense or cost too much", async () => {
  const person = await maya();
  const problems = await Promise.all(
    [
      { at: inHours(-1) },
      {},
      { at: inHours(1), cron: "0 8 * * *" },
      { cron: "*/5 * * * *" },
      { cron: "0 0 30 2 *" },
      { cron: "every day" },
    ].map(async (args) => (await remind(person, args)).text),
  );
  expect(problems).toEqual([
    expect.stringMatching(/^That time has passed\. It is now/),
    "Give either at or cron, not both.",
    "Give either at or cron, not both.",
    "A reminder can't repeat more than once an hour.",
    "That schedule never comes around.",
    expect.stringMatching(/^cron: expected 5 fields/),
  ]);
  expect(await list(person)).toBe("No reminders are set.");
});
