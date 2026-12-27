import { describe, expect, it } from "vitest";
import { GoogleUnclearError } from "@/lib/providers/google-calendar";
import { saveCredential } from "@/lib/credentials";
import type { GoogleFault } from "../../dev/google-stub";
import { setUpWorld, type Person } from "../support/world";

// The clock starts on Tuesday, December 29, 2026 at 10:00 AM in New York.
const world = setUpWorld({ calendar: "google" });
const { google } = world;

async function maya() {
  const person = await world.addPerson({ name: "Maya" });
  await person.text("Hi");
  return person;
}
const events = (person: Person) => google.events(person.tenantId);
const edit = (person: Person, id: string, change: object) =>
  google.edit(person.tenantId, id, { ...change });
const at = (time: string) => ({ dateTime: `2026-12-30T${time}:00-05:00` });
/** An event the owner made in Google itself. */
const lunch = (person: Person, change = {}) =>
  edit(person, "lunch1", {
    ...{ summary: "Lunch", start: at("12:00"), end: at("13:00") },
    ...change,
  });
const guest = { email: "ana@example.com", responseStatus: "accepted" };
const provider = (person: Person) =>
  world.app.providers.calendar!(person.tenantId);
const newEvent = {
  title: "Dentist",
  startsAt: new Date("2026-12-30T20:00:00Z"),
  endsAt: new Date("2026-12-30T21:00:00Z"),
  location: null,
};

describe("a lost answer", () => {
  it.each<GoogleFault[]>([
    ["lose-answer"],
    ["done-but-503"],
    ["lose-request"],
    ["lose-request", "lose-answer"],
  ])("%s, %s: adds the event once", async (...faults) => {
    const person = await maya();
    google.faults.push(...faults.filter(Boolean));
    const { text, isError } = await person.call("calendar_create", {
      title: "Dentist",
      starts_at: "2026-12-30T15:00",
    });
    expect(isError, text).toBe(false);
    expect(events(person)).toHaveLength(1);
  });

  it.each<GoogleFault[]>([
    ["lose-answer"],
    ["done-but-503"],
    ["lose-request"],
    ["lose-request", "lose-answer"],
  ])("%s, %s: moves the event once", async (...faults) => {
    const person = await maya();
    lunch(person);
    const before = google.writes.length;
    google.faults.push(...faults.filter(Boolean));
    const { text } = await person.call("calendar_move", {
      id: "lunch1",
      starts_at: "2026-12-30T14:00",
    });
    expect(text).toContain("2:00 PM to 3:00 PM");
    expect(google.writes.length - before).toBe(1);
  });

  it("finishes under the same ID when every try was unclear", async () => {
    const person = await maya();
    google.faults.push("lose-request", "lose-request");
    const args = { title: "Dentist", starts_at: "2026-12-30T15:00" };
    const first = await person.call("calendar_create", args);
    expect(first).toMatchObject({ isError: true });
    expect(events(person)).toHaveLength(0);
    expect((await person.call("calendar_create", args)).text).toMatch(/^Added/);
    expect(events(person)).toHaveLength(1);
  });

  it("never sends a write again without looking first", async () => {
    const person = await maya();
    const calendar = provider(person);
    const id = crypto.randomUUID();
    const first = await calendar.create(id, newEvent);
    const writes = google.writes.length;
    expect(await calendar.create(id, newEvent)).toEqual(first);
    expect(first.id).toBe(id);

    const moveId = crypto.randomUUID();
    const later = { startsAt: new Date("2026-12-30T22:00:00Z") };
    await calendar.update(moveId, id, first.version, later);
    // The owner edits it afterwards. The mark is still there, so a repeat changes nothing.
    edit(person, id.replaceAll("-", ""), { summary: "Dentist, bring card" });
    const again = await calendar.update(moveId, id, first.version, later);
    expect(again.title).toBe("Dentist, bring card");
    expect(google.writes.length - writes).toBe(1);
  });

  it("isn't reported as nothing written when the sign-in ends meanwhile", async () => {
    const person = await maya();
    const calendar = provider(person);
    await calendar.list(newEvent.startsAt, newEvent.endsAt);
    google.faults.push("lose-answer");
    const saving = calendar.create(crypto.randomUUID(), newEvent);
    const { writes } = google;
    const before = writes.length;
    await expect.poll(() => writes.length, { interval: 0 }).toBe(before + 1);
    google.revoke(person.tenantId);
    // Either the look-up got in first, or the result is unclear. Never a plain refusal.
    await saving.catch((error: unknown) =>
      expect(error).toBeInstanceOf(GoogleUnclearError),
    );
  });
});

describe("events with guests", () => {
  /** Ask to move lunch, and return the code. */
  async function askToMove(person: Person) {
    const { text } = await person.call("calendar_move", {
      id: "lunch1",
      starts_at: "2026-12-30T14:00",
    });
    return /YES ([A-Z0-9]{4})/.exec(text)![1]!;
  }

  it("move after approval, and Google tells the guests", async () => {
    const person = await maya();
    lunch(person, { attendees: [guest] });
    const code = await askToMove(person);
    expect(google.writes.at(-1)?.id).not.toBe("lunch1");
    await person.text(`YES ${code}`);
    expect((await person.call("action_status")).text).toMatch(/^Done/);
    expect(google.writes.at(-1)).toEqual({
      ...{ method: "PATCH", id: "lunch1", mail: "all" },
    });
  });

  it("don't move if the event changed after the owner was asked", async () => {
    const person = await maya();
    lunch(person, { attendees: [guest] });
    const code = await askToMove(person);
    edit(person, "lunch1", { start: at("11:00"), end: at("12:00") });
    const before = google.writes.length;
    await person.text(`YES ${code}`);
    expect((await person.call("action_status")).text).toMatch(
      /^It did not happen\. That event changed in the meantime/,
    );
    expect(google.writes.length).toBe(before);
  });

  it("don't move if it changes between our look and our write", async () => {
    const person = await maya();
    const { etag } = lunch(person);
    const calendar = provider(person);
    // The request is lost, and someone edits the event before the second look.
    google.faults.push("lose-request");
    const moving = calendar.update(crypto.randomUUID(), "lunch1", etag, {
      startsAt: new Date("2026-12-30T22:00:00Z"),
    });
    await expect.poll(() => google.faults.length, { interval: 0 }).toBe(0);
    lunch(person, { summary: "Team lunch" });
    await expect(moving).rejects.toThrow(/changed in the meantime/);
    expect(events(person)[0]!.start).toEqual(at("12:00"));
  });

  it("keep the answers they gave when someone is added", async () => {
    const person = await maya();
    const me = { email: "maya@example.com", self: true };
    const { etag } = lunch(person, { attendees: [me, guest] });
    const event = await provider(person).update(
      crypto.randomUUID(),
      "lunch1",
      etag,
      { guests: ["ana@example.com", "ben@example.com"] },
    );
    expect(event.guests).toEqual(["ana@example.com", "ben@example.com"]);
    expect(events(person)[0]!.attendees).toEqual([
      me,
      guest,
      { email: "ben@example.com" },
    ]);
  });
});

it("tells nobody about the owner's own events", async () => {
  const person = await maya();
  await person.call("calendar_create", {
    title: "Gym",
    starts_at: "2026-12-30T07:00",
  });
  expect(google.writes.at(-1)!.mail).toBe("none");
});

it("won't change an event someone else organizes, or move one that lasts all day", async () => {
  const person = await maya();
  lunch(person, { organizer: { email: "boss@example.com" } });
  const move = (id: string) =>
    person.call("calendar_move", { id, starts_at: "2026-12-30T14:00" });
  expect((await move("lunch1")).text).toMatch(/^Someone else organizes/);
  const day = { start: { date: "2026-12-30" }, end: { date: "2026-12-31" } };
  edit(person, "holiday", { summary: "Holiday", ...day });
  expect((await move("holiday")).text).toMatch(/lasts all day/);
});

it("doesn't count free or declined events as busy, and reads every page", async () => {
  const person = await maya();
  const day = { start: { date: "2026-12-30" }, end: { date: "2026-12-31" } };
  edit(person, "birthday", { ...day, transparency: "transparent" });
  lunch(person);
  edit(person, "declined", {
    ...{ start: at("15:00"), end: at("16:00") },
    attendees: [{ email: "me", self: true, responseStatus: "declined" }],
  });
  edit(person, "office", { ...day, eventType: "workingLocation" });
  const { text } = await person.call("calendar_free", { from: "2026-12-30" });
  expect(text).toContain("9:00 AM to 12:00 PM, 1:00 PM to 6:00 PM");
  const listed = await person.call("calendar_list", { from: "2026-12-30" });
  expect(listed.text.match(/\(id /g)).toHaveLength(3);
});

describe("signing in", () => {
  it("gets a new access token when the old one is refused", async () => {
    const person = await maya();
    await person.call("calendar_list");
    google.expireTokens();
    expect((await person.call("calendar_list")).isError).toBe(false);
  });

  it("asks the owner to connect again after Google revokes it", async () => {
    const person = await maya();
    google.revoke(person.tenantId);
    const { text } = await person.call("calendar_list");
    expect(text).toMatch(/^Google Calendar has to be connected again/);
  });

  it("stops at once when the credential is gone", async () => {
    const person = await maya();
    await person.call("calendar_list");
    await world.database.admin.query(
      "delete from credentials where tenant_id = $1",
      [person.tenantId],
    );
    const { text } = await person.call("calendar_list");
    expect(text).toMatch(/^Google Calendar isn't connected yet/);
  });

  it("stores the refresh token encrypted, and useless to another tenant", async () => {
    const [person, other] = [await maya(), await maya()];
    await saveCredential(world.app, person.tenantId, {
      ...{ provider: "google", scope: "calendar" },
      refreshToken: "refresh-secret",
    });
    const secretOf = async ({ tenantId }: Person) =>
      (
        await world.database.admin.query<{ secret: string }>(
          "select secret from credentials where tenant_id = $1",
          [tenantId],
        )
      ).rows[0]!.secret;
    const secret = await secretOf(person);
    expect(secret).toMatch(/^v1\.test\./);
    expect(secret).not.toContain("refresh-secret");
    await world.database.admin.query(
      "update credentials set secret = $1 where tenant_id = $2",
      [secret, other.tenantId],
    );
    expect(await other.call("calendar_list")).toMatchObject({ isError: true });
  });
});
