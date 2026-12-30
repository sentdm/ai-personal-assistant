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

/** Open conversations with no text and no webhook. Returns the phones. */
async function openQuietly(person: Person, phones: string[]) {
  await person.sent.instances.create(
    person.sentAgentId,
    { instances: phones.map((phone_number) => ({ phone_number })) },
    { idempotencyKey: crypto.randomUUID() },
  );
  return phones;
}

/** Why the last tool call was refused, from the audit log. */
async function lastReason(person: Person) {
  const { rows } = await world.database.admin.query<{ reason: string | null }>(
    "select reason from audit_log where tenant_id = $1 and outcome = 'refused' order by id desc limit 1",
    [person.tenantId],
  );
  return rows[0]?.reason;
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
  it.each(
    (["counts", "one"] as const).flatMap((only) =>
      (["error", "hang", "malformed"] as const).map((reads) => ({
        only,
        reads,
      })),
    ),
  )("refuses if reading $only gives: $reads", async ({ only, reads }) => {
    const person = await maya();
    Object.assign(world.stub.faults, { only, reads });
    expect(await search(person)).toEqual({ text: REFUSED, isError: true });
    expect(await lastReason(person)).toBe("read_failed");
    Object.assign(world.stub.faults, { only: undefined, reads: undefined });
    expect((await search(person)).text).toContain(SECRET);
  });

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

  it("refuses when the one open conversation is a stranger's, and stops it", async () => {
    const person = await maya();
    await person.sent.instances.end(
      person.sentAgentId,
      instanceOf(person, person.phone).id,
    );
    const [quiet] = await openQuietly(person, [newPhone()]);
    expect((await search(person)).text).toBe(REFUSED);
    expect(await lastReason(person)).toBe("owner_not_open");
    await world.settle();
    expect(instanceOf(person, quiet!).state).toBe("ended");
  });

  it("finds the owner's conversation again if it was replaced without our hearing of it", async () => {
    const person = await maya();
    const { rows } = await world.database.admin.query<{ id: string }>(
      "select owner_instance_id id from agents where id = $1",
      [person.connectionId],
    );
    await person.sent.instances.end(person.sentAgentId, rows[0]!.id);
    await world.settle();
    await openQuietly(person, [person.phone]);
    expect((await search(person)).text).toBe(REFUSED);
    await world.settle();
    // Straight away: nobody else was here, so there is nothing to wait for.
    expect((await search(person)).text).toContain(SECRET);
  });

  it("stops every stranger, however many are open", async () => {
    const person = await maya();
    const phones = Array.from({ length: 250 }, newPhone);
    await openQuietly(person, phones);
    expect((await search(person)).text).toBe(REFUSED);
    expect(await lastReason(person)).toBe("other_contact");
    await world.settle();
    await world.settle();
    const open = world.stub
      .instances(person.sentAgentId)
      .filter((i) => i.state !== "ended");
    expect(open.map((i) => i.id)).toEqual([
      instanceOf(person, person.phone).id,
    ]);
  });

  it("tries again if Sent can't list who is connected", async () => {
    const person = await maya();
    const [quiet] = await openQuietly(person, [newPhone()]);
    Object.assign(world.stub.faults, { only: "list", reads: "error" });
    expect((await search(person)).text).toBe(REFUSED);
    await world.settle();
    expect(instanceOf(person, quiet!).state).not.toBe("ended");
    world.stub.faults.reads = undefined;
    world.pass(10_000);
    await world.settle();
    expect(instanceOf(person, quiet!).state).toBe("ended");
  });

  it("takes two reads, however many conversations have ended", async () => {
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

    world.stub.conversationReads.length = 0;
    expect((await search(person)).text).toContain(SECRET);
    expect(world.stub.conversationReads.map((r) => r.read).sort()).toEqual([
      "counts",
      "one",
    ]);
  });

  it("blocks a stranger via Postgres cooldown even if Sent leaves them out of the count after the webhook lands", async () => {
    const person = await maya();
    const phone = newPhone();
    const answers: ToolAnswer[] = [];
    world.nextTurn(async (turn) => {
      world.stub.faults.hidden.add(instanceOf(person, phone).id);
      world.stub.faults.reads = "stale";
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

  // KNOWN GAP (S3). If Sent leaves a stranger out of its count AND no webhook has landed yet,
  // we can't see them. This test records that narrowed gap until Sent signs caller identity on MCP calls.
  it("lets a stranger through only if Sent leaves them out of the count before any webhook lands", async () => {
    const person = await maya();
    const quiet = newPhone();
    const { created } = await person.sent.instances.create(
      person.sentAgentId,
      { instances: [{ phone_number: quiet }] },
      { idempotencyKey: crypto.randomUUID() },
    );
    world.stub.faults.hidden.add(created[0]!.instance_id);
    world.stub.faults.reads = "stale";
    expect((await search(person)).text).toContain(SECRET);
  });
});
