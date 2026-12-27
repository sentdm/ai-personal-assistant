import { describe, expect, it } from "vitest";
import { setUpWorld, type Person } from "../support/world";

// Our own fake, then the real Google adapter against a stand-in for Google. Both must behave
// the same to the owner.
describe.each(["fake", "google"] as const)("on the %s calendar", (calendar) => {
  // The clock starts on Tuesday, December 29, 2026 at 10:00 AM in New York.
  const world = setUpWorld({ calendar });

  async function maya() {
    const person = await world.addPerson({ name: "Maya" });
    await person.text("Hi");
    return person;
  }

  async function add(person: Person, title: string, starts_at: string) {
    const { text } = await person.call("calendar_create", { title, starts_at });
    return {
      text,
      id: /\(id ([\w-]+)\)/.exec(text)![1]!,
      receipt: /receipt ([\w-]+)/.exec(text)![1]!,
    };
  }
  const list = async (person: Person, args = {}) =>
    (await person.call("calendar_list", args)).text;

  describe("the owner's own events", () => {
    it("adds, lists, moves and cancels without asking", async () => {
      const person = await maya();
      const { id, text } = await add(person, "Dentist", "2026-12-30T15:00");
      expect(text).toMatch(
        /^Added "Dentist", Wed, Dec 30, 3:00 PM to 4:00 PM \(id/,
      );
      expect(await list(person)).toBe(
        "It is now Tue, Dec 29, 10:00 AM.\nNothing on the calendar for those days.",
      );
      expect(await list(person, { days: 2 })).toContain(
        `- "Dentist", Wed, Dec 30, 3:00 PM to 4:00 PM (id ${id})`,
      );

      const moved = await person.call("calendar_move", {
        id,
        starts_at: "2026-12-31T09:30",
      });
      expect(moved.text).toMatch(
        /^Moved\. It is now "Dentist", Thu, Dec 31, 9:30 AM to 10:30 AM\./,
      );
      const gone = await person.call("calendar_cancel", { id });
      expect(gone.text).toMatch(/^Cancelled "Dentist"/);
      expect(await list(person, { days: 7 })).toContain(
        "Nothing on the calendar",
      );
      expect((await person.call("calendar_cancel", { id })).text).toMatch(
        /already done/,
      );
    });

    it("finds free time around events, from now on", async () => {
      const person = await maya();
      await add(person, "Lunch", "2026-12-29T12:00");
      await add(person, "Overlaps lunch", "2026-12-29T12:30");
      await add(person, "Early", "2026-12-30T08:30");
      const { text } = await person.call("calendar_free", {
        days: 2,
        minutes: 60,
      });
      expect(text.split("\n").slice(1)).toEqual([
        "- Tue, Dec 29: 10:00 AM to 12:00 PM, 1:30 PM to 6:00 PM",
        "- Wed, Dec 30: 9:30 AM to 6:00 PM",
      ]);
    });

    it("undoes each kind of change once", async () => {
      const person = await maya();
      const { id, receipt } = await add(person, "Gym", "2026-12-30T07:00");
      const move = await person.call("calendar_move", {
        id,
        starts_at: "2026-12-30T18:00",
      });
      const undoMove = /receipt ([\w-]+)/.exec(move.text)![1]!;

      // The older change can't be undone while a newer one stands.
      expect(
        (await person.call("action_undo", { receipt_id: receipt })).text,
      ).toMatch(/^Something newer/);
      expect(
        (await person.call("action_undo", { receipt_id: undoMove })).text,
      ).toContain("7:00 AM to 8:00 AM");
      expect(
        (await person.call("action_undo", { receipt_id: undoMove })).text,
      ).toBe("That was already undone.");

      const cancel = await person.call("calendar_cancel", { id });
      await person.call("action_undo", {
        receipt_id: /receipt ([\w-]+)/.exec(cancel.text)![1]!,
      });
      expect(await list(person, { days: 2 })).toContain('"Gym"');
    });

    it("can move somewhere, away and back again", async () => {
      const person = await maya();
      const { id } = await add(person, "Call", "2026-12-30T10:00");
      for (const hour of ["11", "12", "11"])
        await person.call("calendar_move", {
          id,
          starts_at: `2026-12-30T${hour}:00`,
        });
      expect(await list(person, { days: 2 })).toContain("11:00 AM to 12:00 PM");
    });

    it("refuses bad times and unknown events", async () => {
      const person = await maya();
      for (const starts_at of [
        "tomorrow",
        "2026-02-30T10:00",
        "2026-12-30T25:00",
      ])
        expect(
          await person.call("calendar_create", { title: "X", starts_at }),
        ).toMatchObject({ isError: true });
      for (const id of ["nope", crypto.randomUUID()])
        expect((await person.call("calendar_cancel", { id })).text).toBe(
          "There is no event with that id.",
        );
    });
  });
});
