import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ToolError, writeTool } from "@/lib/mcp/registry";
import { TOOLS } from "@/lib/tools";
import { NO_ANSWER } from "../../dev/sent-stub/stub";
import { setUpWorld } from "../support/world";

/** Counts what really happened, the way an outside service would. */
const done: { writeId: string; text: string }[] = [];
let fail: "before" | "after" | "clearly" | "hang" | undefined;
/** Holds the next write until the test lets it go. */
let gate: Promise<void> | undefined;

const probe = writeTool({
  name: "probe",
  description: "Test only.",
  input: z.strictObject({ text: z.string() }),
  prepare: () => ({ capabilities: ["memory.write"], summary: "Probe." }),
  async write({ writeId }, { text }) {
    const mode = fail;
    const wait = gate;
    fail = gate = undefined;
    await wait;
    if (mode === "clearly") throw new ToolError("That slot is taken.");
    if (mode === "before") throw new Error("secret detail");
    if (!done.some((d) => d.writeId === writeId)) done.push({ writeId, text });
    if (mode === "after") throw new Error("connection lost");
    if (mode === "hang") await new Promise(() => {});
    return { text: `Did ${text}.` };
  },
});

const world = setUpWorld({ tools: new Map(TOOLS).set("probe", probe) });

async function maya() {
  const person = await world.addPerson({ name: "Maya" });
  await person.text("Hi");
  return person;
}
const count = (text: string) => done.filter((d) => d.text === text).length;

describe("repeated writes", () => {
  it("does the same call once and says so", async () => {
    const person = await maya();
    expect((await person.call("probe", { text: "a" })).text).toBe("Did a.");
    const again = await person.call("probe", { text: "a" });
    expect(again.text).toMatch(/^Did a\.\nThis was already done at .+ so/);
    expect(count("a")).toBe(1);
  });

  it("does it once when identical calls arrive together", async () => {
    const person = await maya();
    await Promise.all(
      Array.from({ length: 5 }, () => person.call("probe", { text: "b" })),
    );
    expect(count("b")).toBe(1);
  });

  it("does it once when the answer is lost and the agent tries again", async () => {
    const person = await maya();
    world.stub.faults.dropAnswers = 1;
    const answers: string[] = [];
    await person.text("Go", async (turn) => {
      answers.push((await turn.call("probe", { text: "c" })).text);
      answers.push((await turn.call("probe", { text: "c" })).text);
    });
    expect(answers[0]).toBe(NO_ANSWER);
    expect(answers[1]).toMatch(/^Did c\.\nThis was already done/);
    expect(count("c")).toBe(1);
  });

  it("does it again after ten minutes, for other arguments, or for someone else", async () => {
    const [person, other] = [await maya(), await maya()];
    await person.call("probe", { text: "d" });
    await person.call("probe", { text: "e" });
    await other.call("probe", { text: "d" });
    world.pass(10 * 60_000);
    await person.call("probe", { text: "d" });
    expect([count("d"), count("e")]).toEqual([3, 1]);
  });

  it("allows A, B, A on one contact", async () => {
    const person = await maya();
    const save = (phone: string) =>
      person.call("contacts_upsert", { name: "Ana", phone });
    await save("+12125550142");
    await save("+12125550143");
    await save("+12125550142");
    expect(
      (await person.call("contacts_search", { query: "Ana" })).text,
    ).toContain("+12125550142");
  });
});

describe("failed writes", () => {
  it("finishes a write whose outcome was unknown, under the same ID", async () => {
    const person = await maya();
    fail = "after";
    const first = await person.call("probe", { text: "f" });
    expect(first.isError).toBe(true);
    expect(first.text).not.toContain("connection lost");
    expect((await person.call("probe", { text: "f" })).text).toBe("Did f.");
    expect(count("f")).toBe(1);
  });

  it("starts over when nothing was written", async () => {
    const person = await maya();
    fail = "clearly";
    expect(await person.call("probe", { text: "g" })).toEqual({
      text: "That slot is taken.",
      isError: true,
    });
    expect((await person.call("probe", { text: "g" })).text).toBe("Did g.");
  });

  it("answers before Sent gives up, and tells the agent to check", async () => {
    const person = await maya();
    fail = "hang";
    const slow = await person.call("probe", { text: "h" });
    expect(slow.isError).toBe(true);
    expect(slow.text).toContain("Check the result before trying again");
    // The first try may still be writing, so another can't start until its time is surely up.
    expect((await person.call("probe", { text: "h" })).isError).toBe(true);
    world.pass(6_000);
    expect((await person.call("probe", { text: "h" })).text).toBe("Did h.");
    expect(count("h")).toBe(1);
  });

  it("keeps the ID when a finished-off write is refused", async () => {
    const person = await maya();
    fail = "after";
    await person.call("probe", { text: "i" });
    fail = "clearly";
    await person.call("probe", { text: "i" });
    expect((await person.call("probe", { text: "i" })).text).toBe("Did i.");
    expect(count("i")).toBe(1);
  });
});

describe("the same write twice at once", () => {
  /** Start a write, then the same one again while the first is still running. */
  async function overlap(text: string, mode?: typeof fail) {
    const person = await maya();
    const { promise, resolve } = Promise.withResolvers<void>();
    gate = promise;
    fail = mode;
    const first = person.call("probe", { text });
    await vi.waitFor(() => expect(gate).toBeUndefined());
    const second = person.call("probe", { text });
    await new Promise((done) => setTimeout(done, 50));
    resolve();
    return (await Promise.all([first, second])).map((a) => a.text);
  }

  it("waits for the first and gives its answer", async () => {
    const [first, second] = await overlap("j");
    expect(first).toBe("Did j.");
    expect(second).toMatch(/^Did j\.\nThis was already done/);
    expect(count("j")).toBe(1);
  });

  it("does it if the first wrote nothing", async () => {
    expect(await overlap("k", "clearly")).toEqual([
      "That slot is taken.",
      "Did k.",
    ]);
  });

  it("answers both without an error when only one can succeed", async () => {
    const person = await maya();
    const saved = await person.call("memory_search");
    expect(saved.isError).toBe(false);
    await person.call("memory_save", { text: "She likes ramen." });
    const found = (await person.call("memory_search")).text;
    const id = /\(id ([\w-]+)\)/.exec(found)![1]!;
    const forget = () => person.call("memory_forget", { id });
    const answers = await Promise.all([forget(), forget()]);
    expect(answers.map((a) => a.isError)).toEqual([false, false]);
    // The finished write is still on record, so saving it again is a new write.
    await person.call("memory_save", { text: "She likes ramen." });
    expect((await person.call("memory_search")).text).toContain("ramen");
  });

  it("can still undo to how things were before", async () => {
    const person = await maya();
    const save = (phone: string) =>
      person.call("contacts_upsert", { name: "Ana", phone });
    await save("+12125550142");
    const [{ text }] = await Promise.all([
      save("+12125550143"),
      save("+12125550143"),
    ]);
    await person.call("action_undo", {
      receipt_id: /receipt ([\w-]+)/.exec(text)![1]!,
    });
    expect(
      (await person.call("contacts_search", { query: "Ana" })).text,
    ).toContain("+12125550142");
    // Nothing changed this time, so there is nothing to undo.
    world.pass(11 * 60_000);
    expect((await save("+12125550142")).text).not.toContain("undo");
  });
});

it("checks arguments and tool names before anything else", async () => {
  const person = await maya();
  expect(await person.call("memory_save", { text: "" })).toMatchObject({
    isError: true,
  });
  // No tool takes a user, tenant or account ID.
  const extra = await person.call("memory_search", { tenant_id: "x" });
  expect(extra.text).toMatch(/^Check the arguments\./);
  expect((await person.call("no_such_tool")).text).toBe(
    "There is no tool named no_such_tool.",
  );
});

it("audits every call without its contents", async () => {
  const person = await maya();
  await person.call("memory_save", { text: "The gate code is 4417." });
  await person.call("memory_search", { query: "gate" });
  const { rows } = await world.database.admin.query(
    "select * from audit_log where tenant_id = $1 order by id",
    [person.tenantId],
  );
  expect(rows).toMatchObject([
    { event: "memory_save", outcome: "ok" },
    { event: "memory_search", outcome: "ok" },
  ]);
  // Random IDs can hold any digits.
  const withoutIds = JSON.stringify(rows).replaceAll(
    /[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}/g,
    "",
  );
  expect(withoutIds).not.toMatch(/4417|gate/);
});
