import { beforeAll, describe, expect, it } from "vitest";
import { REFUSED } from "@/lib/mcp/broker";
import { TOOLS } from "@/lib/tools";
import { newPhone, setUpWorld, type Person } from "../support/world";

/** In everything B saves, so any leak shows up in the text. */
const SECRET = "zebra-4417";
const TENANT_TABLES = [
  ...["memories", "contacts", "actions", "approvals", "receipts"],
  ...["reminders", "wakes", "audit_log", "fake_events", "fake_emails"],
  ...["credentials", "seen_addresses", "consents", "generated_files"],
  ...["integrations", "provider_writes"],
];

const idIn = (text: string) => /\(id ([\w-]+)\)/.exec(text)![1]!;

describe.each(["fake", "google"] as const)("on the %s calendar", (calendar) => {
  const world = setUpWorld({ calendar });

  async function join(name: string) {
    const person = await world.addPerson({ name });
    await person.text("Hi");
    return person;
  }

  /** Someone with a row of every kind, and the IDs an outsider would need. */
  async function withEverything(name: string) {
    const person = await join(name);
    const saved = await person.call("memory_save", { text: `Code ${SECRET}.` });
    await person.call("contacts_upsert", {
      name: `Ana ${SECRET}`,
      email: "ana@example.com",
    });
    const event = await person.call("calendar_create", {
      title: `Dentist ${SECRET}`,
      starts_at: "2026-12-30T15:00",
    });
    const reminder = await person.call("reminder_create", {
      text: `Call ${SECRET}.`,
      at: "2027-06-01T09:00",
    });
    const asked = await person.call("email_send", {
      to: ["ana@example.com"],
      subject: SECRET,
      body: SECRET,
    });
    const { rows } = await world.database.admin.query<{ id: string }>(
      `insert into fake_emails (tenant_id, folder, sender, recipients, subject, body)
     values ($1, 'inbox', 'x@example.com', '{}', $2, $2) returning id`,
      [person.tenantId, SECRET],
    );
    return {
      person,
      code: /YES ([A-Z0-9]{4})/.exec(asked.text)![1]!,
      ids: {
        memory: /receipt ([\w-]+)/.exec(saved.text)![1]!,
        event: idIn(event.text),
        reminder: idIn(reminder.text),
        action: /with action ([\w-]+)/.exec(asked.text)![1]!,
        email: rows[0]!.id,
      },
    };
  }

  /** Everything one tenant has in the database, apart from the audit log. */
  async function snapshot({ tenantId }: Person) {
    const tables: Record<string, unknown[]> = {};
    for (const table of TENANT_TABLES.filter((t) => t !== "audit_log")) {
      const { rows } = await world.database.admin.query(
        `select * from ${table} where tenant_id = $1 order by id`,
        [tenantId],
      );
      tables[table] = rows;
    }
    if (calendar === "google")
      tables.google = structuredClone(world.google.events(tenantId));
    return tables;
  }

  /**
   * Good arguments for each tool, built around one ID. A new tool has to be added here before the
   * tests pass, so it can't be left out of them.
   */
  const ARGUMENTS: Record<string, (id: string) => Record<string, unknown>> = {
    memory_save: () => ({ text: "Mine." }),
    memory_search: () => ({ query: SECRET }),
    memory_forget: (id) => ({ id }),
    contacts_search: () => ({ query: "Ana" }),
    contacts_upsert: () => ({ name: `Ana ${SECRET}`, notes: "Mine." }),
    calendar_list: () => ({ from: "2026-12-29", days: 31 }),
    calendar_free: () => ({ from: "2026-12-30" }),
    calendar_create: () => ({ title: "Mine", starts_at: "2026-12-30T15:00" }),
    calendar_move: (id) => ({ id, starts_at: "2026-12-31T15:00" }),
    calendar_cancel: (id) => ({ id }),
    calendar_invite: (id) => ({ id, guests: ["eve@example.com"] }),
    email_search: () => ({ query: SECRET }),
    email_read: (id) => ({ id }),
    email_send: (id) => ({
      to: ["eve@example.com"],
      subject: "Hi",
      body: "Hi",
      reply_to_id: id,
    }),
    action_status: (id) => ({ action_id: id }),
    action_undo: (id) => ({ receipt_id: id }),
    reminder_create: () => ({ text: "Mine.", at: "2027-06-01T09:00" }),
    reminder_list: () => ({}),
    reminder_cancel: (id) => ({ id }),
    file_create: () => ({ title: "Summary", body: "Mine." }),
    web_search: () => ({ query: "ramen" }),
    web_fetch: () => ({ url: "https://example.com/" }),
  };

  it("covers every tool", () => {
    expect(Object.keys(ARGUMENTS).sort()).toEqual([...TOOLS.keys()].sort());
  });

  describe("someone else's token", () => {
    let owner: Awaited<ReturnType<typeof withEverything>>;
    let other: Person;
    beforeAll(async () => {
      owner = await withEverything("Sam");
      other = await join("Maya");
    });

    it.each(Object.entries(ARGUMENTS))(
      "%s shows and changes nothing of theirs",
      async (tool, args) => {
        const before = await snapshot(owner.person);
        for (const id of Object.values(owner.ids)) {
          const { text } = await other.call(tool, args(id));
          // A search repeats what was asked for in its own arguments, never in the answer.
          expect(text.replace(`Ana ${SECRET}: Mine.`, "")).not.toContain(
            SECRET,
          );
          expect(text).not.toBe(REFUSED);
        }
        await world.settle();
        expect(await snapshot(owner.person)).toEqual(before);
      },
    );

    it("can still find it all with their own", async () => {
      const { person, ids } = owner;
      for (const [tool, args] of [
        ["memory_search", {}],
        ["contacts_search", {}],
        ["calendar_list", { days: 7 }],
        ["email_read", { id: ids.email }],
        ["reminder_list", {}],
      ] as const)
        expect((await person.call(tool, args)).text, tool).toContain(SECRET);
    });
  });

  it("an unknown or empty token gets nowhere", async () => {
    for (const token of ["", "x", "mcp_guess"])
      expect((await world.callAs(token, "memory_search")).text).toBe(
        "HTTP 401",
      );
  });

  describe("one phone in two workspaces", () => {
    it("keeps tools, approvals and data apart", async () => {
      const phone = newPhone();
      const work = await world.addPerson({ name: "Maya", phone });
      const home = await world.addPerson({ name: "Maya", phone });
      expect(home.userId).toBe(work.userId);
      expect(home.tenantId).not.toBe(work.tenantId);
      await work.text("Hi");
      await home.text("Hi");

      await work.call("memory_save", { text: `Work ${SECRET}.` });
      expect((await home.call("memory_search")).text).toBe(
        "Nothing saved matches.",
      );
      const { text } = await work.call("email_send", {
        to: ["ana@example.com"],
        subject: "Hi",
        body: "Hi",
      });
      const code = /YES ([A-Z0-9]{4})/.exec(text)![1]!;
      // The right person and the right code, but texted to their other assistant.
      await home.text(`YES ${code}`);
      expect((await work.call("action_status")).text).toMatch(/^Not approved/);
      await work.text(`YES ${code}`);
      expect((await work.call("action_status")).text).toMatch(/^Done/);
      expect((await home.call("action_status")).isError).toBe(true);
    });

    it("losing one workspace leaves the other working", async () => {
      const phone = newPhone();
      const work = await world.addPerson({ name: "Maya", phone });
      const home = await world.addPerson({ name: "Maya", phone });
      const teammate = await world.addPerson({
        name: "Sam",
        workspaceId: work.workspaceId,
      });
      for (const person of [work, home, teammate]) await person.text("Hi");
      await world.database.admin.query(
        "update tenants set status = 'revoked' where id = $1",
        [work.tenantId],
      );
      expect((await work.call("memory_search")).text).toBe("HTTP 401");
      expect((await home.call("memory_search")).isError).toBe(false);
      expect((await teammate.call("memory_search")).isError).toBe(false);
    });
  });

  it("someone else can't approve an action, even with the code", async () => {
    const owner = await withEverything("Sam");
    const other = await join("Maya");
    await other.text(`YES ${owner.code}`);
    // Nor by texting the owner's own assistant.
    await world.textAs(
      other.phone,
      owner.person.sentAgentId,
      `YES ${owner.code}`,
    );
    const { rows } = await world.database.admin.query(
      "select status from approvals where id = $1",
      [owner.ids.action],
    );
    expect(rows).toEqual([{ status: "pending" }]);
  });

  it("calls from many people at once stay apart", async () => {
    const people = await Promise.all(
      Array.from({ length: 8 }, (_, i) => world.addPerson({ name: `P${i}` })),
    );
    for (const person of people) await person.text("Hi");
    await Promise.all(
      people.flatMap((person, i) =>
        [1, 2, 3].map((n) =>
          person.call("memory_save", { text: `person-${i} note-${n}` }),
        ),
      ),
    );
    const found = await Promise.all(people.map((p) => p.call("memory_search")));
    found.forEach(({ text }, i) => {
      expect(text.match(/person-\d+/g)).toEqual(Array(3).fill(`person-${i}`));
    });
  });
});
