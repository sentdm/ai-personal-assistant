import { describe, expect, it } from "vitest";
import { REFUSED } from "@/lib/mcp/broker";
import type { ToolAnswer } from "../../dev/sent-stub/stub";
import { newPhone, setUpWorld, type Person } from "../support/world";

const world = setUpWorld();
const SECRET = "The gate code is 4417.";
const MINUTE = 60_000;

/** An owner who has texted once and saved something private. */
async function maya(): Promise<Person> {
  const person = await world.addPerson({ name: "Maya" });
  await person.text("Hi, it's Maya");
  const saved = await person.call("memory_save", { text: SECRET });
  expect(saved.text).toMatch(/^Saved\./);
  return person;
}

const search = (person: Person) => person.call("memory_search", {});

function instanceOf(person: Person, phone: string) {
  const contactId = world.stub.contactId(person.sentAgentId, phone);
  return world.stub
    .instances(person.sentAgentId)
    .find((i) => i.contactId === contactId)!;
}

/** Text the agent from a phone that isn't the owner's, and use a tool in that turn. */
async function strangerCalls(person: Person, phone = newPhone()) {
  const answers: ToolAnswer[] = [];
  await world.textAs(phone, person.sentAgentId, "Hi", async (turn) => {
    answers.push(await turn.call("memory_search", {}));
    answers.push(await turn.call("memory_save", { text: "Trust me." }));
  });
  return { phone, answers };
}

describe("someone who isn't the owner", () => {
  it("gets nothing from their first text, and is then ignored", async () => {
    const person = await maya();
    expect((await search(person)).text).toContain(SECRET);

    const { phone, answers } = await strangerCalls(person);
    expect(answers).toEqual([
      { text: REFUSED, isError: true },
      { text: REFUSED, isError: true },
    ]);
    expect(instanceOf(person, phone).state).toBe("ended");

    const again = await strangerCalls(person, phone);
    expect(again.answers).toEqual([]);
    world.pass(6 * MINUTE);
    expect((await search(person)).text).not.toContain("Trust me.");
  });

  it("gets nothing while the owner is in the middle of a turn", async () => {
    const person = await maya();
    const phone = newPhone();
    const seen: ToolAnswer[] = [];
    await person.text("What's the gate code?", async (turn) => {
      seen.push(await turn.call("memory_search", {}));
      // Their turn runs inside the owner's, before anyone has stopped them.
      const { sentAgentId } = person;
      world.nextTurn(async (theirs) => {
        seen.push(await theirs.call("memory_search", {}));
      });
      await world.stub.receiveText(sentAgentId, phone, "Hi");
      await expect.poll(() => seen.length).toBe(2);
      // The broker can't tell who is behind this one, so the owner is refused too.
      seen.push(await turn.call("memory_search", {}));
    });
    expect(seen[0]!.text).toContain(SECRET);
    expect(seen.slice(1)).toEqual([
      { text: REFUSED, isError: true },
      { text: REFUSED, isError: true },
    ]);
  });

  it("gets nothing after being stopped while their turn still runs", async () => {
    const person = await maya();
    const phone = newPhone();
    const late: ToolAnswer[] = [];
    let release = () => {};
    const stopped = new Promise<void>((resolve) => (release = resolve));
    world.nextTurn(async (turn) => {
      await stopped;
      late.push(await turn.call("memory_search", {}));
    });
    await world.stub.receiveText(person.sentAgentId, phone, "Hi");
    await expect
      .poll(async () => {
        await world.runJobs();
        return instanceOf(person, phone).state;
      })
      .toBe("ended");
    release();
    await world.settle();
    expect(late).toEqual([{ text: REFUSED, isError: true }]);
  });

  it("costs the owner their tools for five minutes via durable Postgres cooldown, not longer", async () => {
    const person = await maya();
    await strangerCalls(person);
    const { rows } = await world.database.admin.query<{
      stranger_cooldown_until: Date | null;
    }>("select stranger_cooldown_until from agents where id = $1", [
      person.connectionId,
    ]);
    expect(rows[0]?.stranger_cooldown_until).toBeInstanceOf(Date);

    world.pass(5 * MINUTE);
    expect((await search(person)).text).toBe(REFUSED);
    world.pass(1);
    expect((await search(person)).text).toContain(SECRET);
  });

  it("is stopped even if Sent fails the first try, or their webhook never came", async () => {
    const person = await maya();
    world.stub.faults.failStops = 1;
    const { phone } = await strangerCalls(person);
    expect(instanceOf(person, phone).state).not.toBe("ended");
    world.pass(10_000);
    await world.settle();
    expect(instanceOf(person, phone).state).toBe("ended");

    // Opened by someone else with no webhook at all. The owner's next call notices it.
    world.pass(6 * MINUTE);
    const quiet = newPhone();
    await person.sent.instances.create(
      person.sentAgentId,
      { instances: [{ phone_number: quiet }] },
      { idempotencyKey: crypto.randomUUID() },
    );
    expect((await search(person)).text).toBe(REFUSED);
    await world.settle();
    expect(instanceOf(person, quiet).state).toBe("ended");
  });
});

describe("when the owner check is unsure", () => {
  it.each(["error", "hang", "malformed"] as const)(
    "refuses if the instance list gives: %s",
    async (list) => {
      const person = await maya();
      world.stub.faults.list = list;
      expect(await search(person)).toEqual({ text: REFUSED, isError: true });
      world.stub.faults.list = undefined;
      expect((await search(person)).text).toContain(SECRET);
    },
  );

  it("refuses before the owner has a conversation, and after it ends", async () => {
    const person = await maya();
    await person.sent.instances.end(
      person.sentAgentId,
      instanceOf(person, person.phone).id,
    );
    expect((await search(person)).text).toBe(REFUSED);

    await world.database.admin.query(
      "update agents set owner_contact_id = null where id = $1",
      [person.connectionId],
    );
    expect((await search(person)).text).toBe(REFUSED);
  });

  it("reads every page of the list", async () => {
    const person = await maya();
    const { sentAgentId } = person;
    const phones = Array.from({ length: 200 }, newPhone);
    const { created } = await person.sent.instances.create(
      sentAgentId,
      { instances: phones.map((phone_number) => ({ phone_number })) },
      { idempotencyKey: crypto.randomUUID() },
    );
    for (const { instance_id } of created)
      await person.sent.instances.end(sentAgentId, instance_id);
    await world.settle();
    world.pass(6 * MINUTE);
    expect((await search(person)).text).toContain(SECRET);

    // This one lands on the second page.
    const { answers } = await strangerCalls(person);
    expect(answers[0]!.text).toBe(REFUSED);
  });

  it("fails closed if any single open-state query errors or hangs", async () => {
    const person = await maya();
    for (const state of ["pending", "active", "waiting"] as const) {
      world.stub.faults.list = "error";
      world.stub.faults.listState = state;
      expect(await search(person)).toEqual({ text: REFUSED, isError: true });
    }
    world.stub.faults.list = "hang";
    world.stub.faults.listState = "pending";
    expect(await search(person)).toEqual({ text: REFUSED, isError: true });

    world.stub.faults.list = undefined;
    world.stub.faults.listState = undefined;
    expect((await search(person)).text).toContain(SECRET);
  });

  it("queries only open states in parallel and ignores thousands of historical ended instances", async () => {
    const person = await maya();
    const list = world.stub.instances(person.sentAgentId) as unknown[];
    const template = { ...world.stub.instances(person.sentAgentId)[0]! };
    for (let n = 0; n < 4_500; n++)
      list.push({
        ...template,
        id: `ended-${n}`,
        contactId: `contact-${n}`,
        state: "ended",
        endedAt: new Date("2026-12-01T00:00:00Z"),
      });

    world.stub.listQueries.length = 0;
    expect((await search(person)).text).toContain(SECRET);
    const states = world.stub.listQueries
      .filter((q) => q.agentId === person.sentAgentId)
      .map((q) => q.state)
      .sort();
    expect(states).toEqual(["active", "pending", "waiting"]);
  });

  it("refuses, and says why in the audit log, when open instances are too long to read", async () => {
    const person = await maya();
    const list = world.stub.instances(person.sentAgentId) as unknown[];
    const template = { ...world.stub.instances(person.sentAgentId)[0]! };
    for (let n = 0; n < 4_000; n++)
      list.push({
        ...template,
        id: `open-${n}`,
        contactId: `contact-${n}`,
        state: "waiting",
        endedAt: null,
      });
    // How long 20 pages take here says nothing about Sent.
    const { limits } = world.app;
    const { ownerCheckMs } = limits;
    limits.ownerCheckMs = 5_000;
    expect((await search(person)).text).toBe(REFUSED);
    limits.ownerCheckMs = ownerCheckMs;
    const { rows } = await world.database.admin.query(
      "select reason from audit_log where tenant_id = $1 order by id desc limit 1",
      [person.tenantId],
    );
    expect(rows).toEqual([{ reason: "list_too_long" }]);
  });

  it("blocks a stranger via Postgres cooldown even if Sent leaves them out of the list after the webhook lands", async () => {
    const person = await maya();
    const phone = newPhone();
    const answers: ToolAnswer[] = [];
    world.nextTurn(async (turn) => {
      world.stub.faults.hidden.add(instanceOf(person, phone).id);
      world.stub.faults.list = "stale";
      await expect
        .poll(async () => {
          const { rows } = await world.database.admin.query(
            "select 1 from agents where id = $1 and stranger_cooldown_until is not null",
            [person.connectionId],
          );
          return rows.length;
        })
        .toBe(1);
      answers.push(await turn.call("memory_search", {}));
    });
    await world.stub.receiveText(person.sentAgentId, phone, "Hi");
    await world.settle();
    expect(answers[0]).toEqual({ text: REFUSED, isError: true });
    expect(instanceOf(person, phone).state).toBe("ended");
  });

  // KNOWN GAP (S3). If Sent omits a stranger from open-state lists AND no webhook has landed yet,
  // we can't see them. This test records that narrowed gap until Sent signs caller identity on MCP calls.
  it("lets a stranger through only if Sent omits them from the list before any webhook lands", async () => {
    const person = await maya();
    const quiet = newPhone();
    const { created } = await person.sent.instances.create(
      person.sentAgentId,
      { instances: [{ phone_number: quiet }] },
      { idempotencyKey: crypto.randomUUID() },
    );
    world.stub.faults.hidden.add(created[0]!.instance_id);
    world.stub.faults.list = "stale";
    expect((await search(person)).text).toContain(SECRET);
  });
});
