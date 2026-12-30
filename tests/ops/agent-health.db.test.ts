import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { nextCheck } from "@/lib/agent-health";
import type { OpsAlert } from "@/lib/ops/alerts";
import { requestWake } from "@/lib/wakes";
import { setUpWorld, type Person } from "../support/world";

const world = setUpWorld();
let alerts: OpsAlert[] = [];

beforeEach(() => {
  alerts = [];
  world.app.onAlert = (alert) => alerts.push(alert);
});
afterEach(() => {
  delete world.app.onAlert;
});

async function maya() {
  const person = await world.addPerson({ name: "Maya" });
  await person.text("Hi");
  return person;
}

const statusOf = (person: Person) =>
  world.stub.agents.find((a) => a.id === person.sentAgentId)?.status;

async function nextCheckAt(person: Person) {
  const { rows } = await world.database.admin.query<{ run_at: Date }>(
    `select run_at from jobs
     where tenant_id = $1 and kind = 'check_agent' and status = 'queued'`,
    [person.tenantId],
  );
  expect(rows.length).toBeLessThanOrEqual(1);
  return rows[0]?.run_at;
}

async function passTo(at: Date) {
  world.pass(at.getTime() - world.now.getTime());
  await world.settle();
}

it("resumes an agent that hit its cap once the new month starts", async () => {
  const person = await maya();
  world.stub.pause(person.sentAgentId);
  await world.settle();
  expect(alerts).toEqual([
    {
      kind: "agent_down",
      tenantId: person.tenantId,
      status: "paused",
      reason: "spend_cap",
    },
  ]);

  // Texts wait at Sent, and looking again changes nothing while the cap is reached.
  expect(await person.text("Are you there?")).toEqual([]);
  await passTo((await nextCheckAt(person))!);
  expect(statusOf(person)).toBe("paused");
  expect(alerts).toHaveLength(1);

  world.stub.resetSpend(person.sentAgentId);
  const before = world.stub.outbox.length;
  await passTo((await nextCheckAt(person))!);
  expect(statusOf(person)).toBe("live");
  expect(world.stub.outbox.slice(before)).toMatchObject([{ text: "ok" }]);
  expect(await nextCheckAt(person)).toBeUndefined();
});

it("looks again when Sent refuses to resume it", async () => {
  const person = await maya();
  world.stub.pause(person.sentAgentId);
  // Sent says it may be resumed, and then more spend arrives.
  const spy = vi
    .spyOn(person.sent.agents, "getGuardrails")
    .mockResolvedValueOnce({
      status: "paused",
      pause_reason: "spend_cap",
      can_resume_spend: true,
    });
  await world.settle();
  spy.mockRestore();
  expect(statusOf(person)).toBe("paused");
  expect(alerts).toMatchObject([
    { kind: "agent_down", reason: "CONFLICT_023" },
  ]);
  expect(await nextCheckAt(person)).toBeDefined();
});

it("never resumes an agent that somebody paused or stopped", async () => {
  const [paused, stopped] = [await maya(), await maya()];
  world.stub.pause(paused.sentAgentId, null);
  await stopped.sent.agents.stop(stopped.sentAgentId, {
    idempotencyKey: "stop-by-hand",
  });
  await world.settle();
  expect(statusOf(paused)).toBe("paused");
  expect(alerts.map((a) => a.kind === "agent_down" && a.status).sort()).toEqual(
    ["paused", "stopped"],
  );
  expect(await nextCheckAt(paused)).toBeUndefined();
  expect(await nextCheckAt(stopped)).toBeUndefined();
});

it("keeps looking after Sent fails for a while", async () => {
  const person = await maya();
  const spy = vi
    .spyOn(person.sent.agents, "getGuardrails")
    .mockRejectedValue(new Error("down"));
  world.stub.pause(person.sentAgentId);
  for (let i = 0; i < 6; i++) {
    await world.settle();
    world.pass(60_000);
  }
  spy.mockRestore();
  expect(alerts).toMatchObject([
    { kind: "job_failed", jobKind: "check_agent" },
  ]);
  world.stub.resetSpend(person.sentAgentId);
  await passTo((await nextCheckAt(person))!);
  expect(statusOf(person)).toBe("live");
});

it("finds a paused agent by a reminder that got no turn, if the event is lost", async () => {
  const person = await maya();
  const agent = world.stub.agents.find((a) => a.id === person.sentAgentId)!;
  Object.assign(agent, { status: "paused", pauseReason: "spend_cap" });
  await world.app.db.tenant(person.tenantId, (tx) =>
    requestWake(tx, person, { instruction: "Say hello.", now: world.now }),
  );
  await world.settle();
  for (let i = 0; i < 3; i++) {
    world.pass(60_000);
    await world.settle();
  }
  expect(statusOf(person)).toBe("live");
});

it("checks daily, right after the month ends, and hourly on the first", () => {
  const next = (at: string) => nextCheck(new Date(at)).toISOString();
  expect(next("2026-12-10T10:00:00Z")).toBe("2026-12-11T10:00:00.000Z");
  expect(next("2026-12-31T10:00:00Z")).toBe("2027-01-01T00:05:00.000Z");
  expect(next("2027-01-01T00:05:00Z")).toBe("2027-01-01T01:05:00.000Z");
});
