import { describe, expect, it } from "vitest";
import { setUpWorld, type Person } from "../support/world";

const world = setUpWorld();
const EMAIL = {
  to: ["ana@example.com"],
  subject: "Lunch",
  body: "Are you free on Friday?",
};

async function maya() {
  const person = await world.addPerson({ name: "Maya" });
  await person.text("Hi");
  return person;
}

/** Ask for something that needs approval and read what the agent was told. */
async function ask(person: Person, tool = "email_send", args: object = EMAIL) {
  const { text } = await person.call(tool, args as Record<string, unknown>);
  const code = /YES ([A-Z0-9]{4})/.exec(text)?.[1];
  const id = /with action ([\w-]+)/.exec(text)?.[1];
  if (!code || !id) throw new Error(`No code in: ${text}`);
  return { text, code, id };
}
const status = async (person: Person, action_id: string) =>
  (await person.call("action_status", { action_id })).text;

async function sent(person: Person) {
  const { rows } = await world.database.admin.query<{ subject: string }>(
    "select subject, recipients, body from fake_emails where tenant_id = $1 and folder = 'sent'",
    [person.tenantId],
  );
  return rows;
}

async function invited(person: Person) {
  const created = await person.call("calendar_create", {
    title: "Planning",
    starts_at: "2026-12-30T15:00",
  });
  const id = /\(id ([\w-]+)\)/.exec(created.text)![1]!;
  const { code } = await ask(person, "calendar_invite", {
    id,
    guests: ["ana@example.com"],
  });
  await person.text(`Yes ${code}`);
  return id;
}

describe("approving by code", () => {
  it("sends only after the owner's YES, and tells the agent how it went", async () => {
    const person = await maya();
    const { text, code, id } = await ask(person);
    expect(text).toContain(
      "Email ana@example.com. Subject: Lunch. Text: Are you free on Friday?",
    );
    expect(await status(person, id)).toContain(`reply YES ${code}`);
    expect(await sent(person)).toEqual([]);

    const answers: string[] = [];
    await person.text(`YES ${code}`, async (turn) => {
      // The agent asks at the same moment our webhook hears about the YES.
      const asked = turn.call("action_status", { action_id: id });
      await expect.poll(() => world.runJobs()).toBeGreaterThan(0);
      answers.push((await asked).text);
      await turn.say("Sent it.");
    });
    expect(answers).toEqual(['Done. Sent "Lunch" to ana@example.com.']);
    expect(await sent(person)).toEqual([
      {
        subject: "Lunch",
        recipients: ["ana@example.com"],
        body: "Are you free on Friday?",
      },
    ]);
    // The agent already knows, so nothing wakes it.
    const before = world.stub.outbox.length;
    world.pass(60_000);
    await world.settle();
    expect(world.stub.outbox.length).toBe(before);
  });

  it("wakes the agent if it never asked for the result", async () => {
    const person = await maya();
    const { code } = await ask(person);
    await person.text(`YES ${code}`);
    const seen: unknown[] = [];
    world.nextTurn(async (turn) => {
      seen.push(turn.context.job);
      await turn.say("Your email went out.");
    });
    world.pass(30_000);
    await world.settle();
    expect(seen).toMatchObject([
      { instruction: expect.stringContaining('Result: Sent "Lunch"') },
    ]);
  });

  it("does nothing after a NO, a plain yes, or a wrong code", async () => {
    const person = await maya();
    const { code, id } = await ask(person);
    // The agent may have lost the id by the time they reply.
    expect((await person.call("action_status")).text).toContain(code);
    await person.text("Yes");
    await person.text("Yes ZZ99");
    await person.text(`Not sure about ${code}`);
    expect(await status(person, id)).toMatch(/^Not approved yet/);
    await person.text(`No ${code}`);
    expect(await status(person, id)).toMatch(/^The owner said no/);
    await person.text(`Yes ${code}`);
    expect(await sent(person)).toEqual([]);
  });

  it("the agent can't approve its own request", async () => {
    const person = await maya();
    const { code } = await ask(person);
    await person.text("What's up?", (turn) => turn.say(`YES ${code}`));
    expect(await sent(person)).toEqual([]);
  });
});

describe("what a code can approve", () => {
  it("nothing after it expires", async () => {
    const person = await maya();
    const { code, id } = await ask(person);
    world.pass(2 * 60 * 60_000);
    await person.text(`YES ${code}`);
    expect(await status(person, id)).toMatch(/^Nobody approved it in time/);
    expect(await sent(person)).toEqual([]);
  });

  it("nothing if the worker reaches it after it expires", async () => {
    const person = await maya();
    const { code, id } = await ask(person);
    world.pass(2 * 60 * 60_000 - 1_000);
    await world.stub.receiveText(
      person.sentAgentId,
      person.phone,
      `YES ${code}`,
    );
    await world.stub.idle();
    world.pass(2_000);
    await world.settle();
    expect(await status(person, id)).toBe(
      "It did not happen. The approval expired first.",
    );
    expect(await sent(person)).toEqual([]);
  });

  it("nothing if the saved action was edited", async () => {
    const person = await maya();
    const { code, id } = await ask(person);
    await world.database.admin.query(
      `update actions set args = jsonb_set(args, '{to}', '["eve@example.com"]') where id = $1`,
      [id],
    );
    await person.text(`YES ${code}`);
    expect(await status(person, id)).toBe(
      "It did not happen. It changed after it was approved.",
    );
    expect(await sent(person)).toEqual([]);
  });

  it("one email, however often it is approved or run", async () => {
    const person = await maya();
    const { code, id } = await ask(person);
    world.stub.faults.repeatWebhooks = true;
    await person.text(`YES ${code}`);
    await person.text(`YES ${code}`);
    // As if a worker died after sending but before recording it.
    await world.database.admin.query(
      "update actions set status = 'running' where id = $1",
      [id],
    );
    await world.database.admin.query(
      "update jobs set status = 'queued', attempts = 0 where dedupe_key = $1",
      [`action:${id}`],
    );
    await world.settle();
    expect(await sent(person)).toHaveLength(1);
    expect(await status(person, id)).toMatch(/^Done\./);
  });

  it("nothing after the owner's access ends", async () => {
    const person = await maya();
    const { code } = await ask(person);
    await world.stub.receiveText(
      person.sentAgentId,
      person.phone,
      `YES ${code}`,
    );
    await world.stub.idle();
    await world.database.admin.query(
      "update tenants set status = 'revoked' where id = $1",
      [person.tenantId],
    );
    await world.settle();
    expect(await sent(person)).toEqual([]);
  });
});

describe("asking again", () => {
  it("gives the same code while the first is open, even much later", async () => {
    const person = await maya();
    const first = await ask(person);
    world.pass(60 * 60_000);
    expect((await ask(person)).code).toBe(first.code);
    const other = await ask(person, "email_send", { ...EMAIL, body: "Hi" });
    expect(other.code).not.toBe(first.code);
  });

  it("points to the result if it was just done, and asks anew later", async () => {
    const person = await maya();
    const { code, id } = await ask(person);
    await person.text(`YES ${code}`);
    const again = await person.call("email_send", EMAIL);
    expect(again.text).toContain(`already approved this. Call action_status`);
    expect(again.text).toContain(id);
    world.pass(10 * 60_000);
    expect((await ask(person)).id).not.toBe(id);
  });
});

describe("events with guests", () => {
  it("ask before inviting, moving or cancelling, and can't be undone", async () => {
    const person = await maya();
    const id = await invited(person);
    const { text } = await person.call("calendar_list", { days: 2 });
    expect(text).toContain("with ana@example.com");

    const move = await ask(person, "calendar_move", {
      id,
      starts_at: "2026-12-30T16:00",
    });
    expect(move.text).toContain(
      'Move "Planning", Wed, Dec 30, 3:00 PM to 4:00 PM, with ana@example.com to Wed, Dec 30, 4:00 PM to 5:00 PM.',
    );
    await person.text(`Yes ${move.code}`);
    const moved = await status(person, move.id);
    expect(moved).toContain("4:00 PM to 5:00 PM");
    expect(moved).not.toContain("undo");
    await ask(person, "calendar_cancel", { id });
  });

  it("don't run an approval if the event changed since", async () => {
    const person = await maya();
    const id = await invited(person);
    const at = (hour: number) => ({ id, starts_at: `2026-12-30T${hour}:00` });
    const first = await ask(person, "calendar_move", at(16));
    const second = await ask(person, "calendar_move", at(17));
    await person.text(`Yes ${second.code}`);
    await person.text(`Yes ${first.code}`);
    expect(await status(person, first.id)).toMatch(
      /^It did not happen\. That event changed/,
    );

    // Moving to 5 PM, away and back is three moves, not a repeat of the first.
    const third = await ask(person, "calendar_move", at(18));
    await person.text(`Yes ${third.code}`);
    const fourth = await ask(person, "calendar_move", at(17));
    expect(fourth.id).not.toBe(second.id);
  });
});
