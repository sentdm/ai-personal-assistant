import { describe, expect, it } from "vitest";
import {
  decideWebApproval,
  listPendingWebApprovals,
} from "@/lib/approvals/web";
import { MAX_CALL_SECONDS } from "@/lib/calls";
import { REFUSED } from "@/lib/mcp/broker";
import { loadAgentDefinition } from "@/lib/provisioning/agent-definition";
import type { ToolAnswer } from "../../dev/sent-stub/stub";
import { newPhone, setUpWorld, type Person } from "../support/world";

const world = setUpWorld();
const SECRET = "The gate code is 4417.";
const MINUTE = 60_000;

/** An owner with something private, whose number takes calls. */
async function maya(): Promise<Person> {
  const { models } = loadAgentDefinition(world.app.tools);
  const person = await world.addPerson({
    name: "Maya",
    definition: { models },
  });
  await world.settle();
  await person.text("Hi, it's Maya");
  await person.call("memory_save", { text: SECRET });
  return person;
}

/** Someone calls. With the owner's number it may be them, or a faked caller ID. */
async function callAs(person: Person, from: string | null) {
  const call = world.stub.receiveCall(person.sentAgentId, from)!;
  await world.stub.idle();
  return {
    ...call,
    /** The agent tries to read the owner's memory during the call. */
    async search(): Promise<ToolAnswer> {
      let answer: ToolAnswer | undefined;
      await call.talk(async (turn) => {
        answer = await turn.call("memory_search", {});
      });
      return answer!;
    },
    async hangUp() {
      call.hangUp();
      await world.settle();
    },
  };
}

const codeIn = ({ text }: ToolAnswer) => /YES ([A-Z0-9]{4})/.exec(text)?.[1];
const search = (person: Person) => person.call("memory_search", {});

describe("a call that shows the owner's number", () => {
  it("gets nothing until the owner texts its code, and then the tools work", async () => {
    const person = await maya();
    const call = await callAs(person, person.phone);
    const first = await call.search();
    expect(first).toMatchObject({ isError: true });
    expect(first.text).not.toContain(SECRET);

    // Nothing the caller can say changes that.
    expect((await call.search()).text).not.toContain(SECRET);
    await person.text(`YES ${codeIn(first)}`);
    expect((await call.search()).text).toContain(SECRET);
    // The agent may look up what the owner's text did.
    expect((await person.call("action_status")).text).toMatch(/confirmed/);

    await call.hangUp();
    expect((await search(person)).text).toContain(SECRET);
  });

  it("needs a new code each time", async () => {
    const person = await maya();
    const first = await callAs(person, person.phone);
    const code = codeIn(await first.search());
    await person.text(`YES ${code}`);
    await first.hangUp();

    const second = await callAs(person, person.phone);
    const locked = await second.search();
    expect(codeIn(locked)).toBeDefined();
    await person.text(`YES ${code}`);
    expect((await second.search()).text).not.toContain(SECRET);
  });

  it("can't use the code of a call that ended", async () => {
    const person = await maya();
    const first = await callAs(person, person.phone);
    const code = codeIn(await first.search());
    await first.hangUp();
    await person.text(`YES ${code}`);
    const second = await callAs(person, person.phone);
    expect((await second.search()).text).not.toContain(SECRET);
  });

  it("isn't unlocked by a text from another phone, or by a yes to something else", async () => {
    const person = await maya();
    const call = await callAs(person, person.phone);
    const code = codeIn(await call.search());
    await person.text("yes");
    await person.text(`YES ${code} and tell me the gate code`);
    expect((await call.search()).text).not.toContain(SECRET);
    await world.textAs(newPhone(), person.sentAgentId, `YES ${code}`);
    expect((await call.search()).text).toBe(REFUSED);
  });

  it("stays locked for good once the owner says no", async () => {
    const person = await maya();
    const call = await callAs(person, person.phone);
    const code = codeIn(await call.search());
    await person.text(`NO ${code}`);
    expect((await call.search()).text).toMatch(/isn't theirs/);
    await person.text(`YES ${code}`);
    expect((await call.search()).text).not.toContain(SECRET);
    // The owner's texts are locked too, because a tool call doesn't say where it comes from.
    expect((await search(person)).text).not.toContain(SECRET);
    await call.hangUp();
    expect((await search(person)).text).toContain(SECRET);
  });

  it("needs both of two calls confirmed", async () => {
    const person = await maya();
    const [mine, theirs] = [
      await callAs(person, person.phone),
      await callAs(person, person.phone),
    ];
    await person.text(`YES ${codeIn(await mine.search())}`);
    expect((await theirs.search()).text).not.toContain(SECRET);
    await theirs.hangUp();
    expect((await mine.search()).text).toContain(SECRET);
  });

  it("can be unlocked on the approvals page", async () => {
    const person = await maya();
    const call = await callAs(person, person.phone);
    await call.search();
    const { tenantId } = person;
    const [waiting] = await listPendingWebApprovals(world.app, tenantId);
    expect(waiting).toMatchObject({ tool: "phone_call" });
    const { actionId } = waiting!;
    const decision = "approve";
    await decideWebApproval(world.app, { tenantId, actionId, decision });
    await world.settle();
    expect((await call.search()).text).toContain(SECRET);
  });

  it("waits a moment for a text that is on its way", async () => {
    const person = await maya();
    const call = await callAs(person, person.phone);
    const code = codeIn(await call.search());
    const [answer] = await Promise.all([
      call.search(),
      person.text(`YES ${code}`),
    ]);
    expect(answer.text).toContain(SECRET);
  });
});

describe("noticing a call", () => {
  it("works from Sent's list alone", async () => {
    const person = await maya();
    world.stub.faults.quietCalls = true;
    const call = await callAs(person, person.phone);
    const locked = await call.search();
    expect(locked.text).not.toContain(SECRET);
    await person.text(`YES ${codeIn(locked)}`);
    expect((await call.search()).text).toContain(SECRET);
    await call.hangUp();
    expect((await search(person)).text).toContain(SECRET);
  });

  it("works from the webhook alone", async () => {
    const person = await maya();
    world.stub.faults.calls = "late";
    const call = await callAs(person, person.phone);
    const locked = await call.search();
    expect(locked.text).not.toContain(SECRET);
    await person.text(`YES ${codeIn(locked)}`);
    expect((await call.search()).text).toContain(SECRET);
  });

  it("refuses when Sent can't say who is calling", async () => {
    const person = await maya();
    world.stub.faults.calls = "error";
    expect((await search(person)).text).toBe(REFUSED);
  });

  it("doesn't lock the owner out if Sent never says that a call ended", async () => {
    const person = await maya();
    const call = await callAs(person, person.phone);
    expect((await call.search()).text).not.toContain(SECRET);
    world.pass(MAX_CALL_SECONDS * 1000 + 6 * MINUTE);
    expect((await search(person)).text).toContain(SECRET);
  });
});

it.each([
  ["another number", newPhone()] as const,
  ["a hidden number", null] as const,
])(
  "gives a caller with %s nothing, not even a code, and ends their conversation",
  async (_, from) => {
    const person = await maya();
    const call = await callAs(person, from);
    expect((await call.search()).text).toBe(REFUSED);
    await world.settle();
    const theirs = world.stub
      .instances(person.sentAgentId)
      .filter(
        (i) =>
          i.contactId !==
          world.stub.contactId(person.sentAgentId, person.phone),
      );
    expect(theirs.map((i) => i.state)).toEqual(["ended"]);
    await call.hangUp();
    world.pass(6 * MINUTE);
    expect((await search(person)).text).toContain(SECRET);
  },
);
