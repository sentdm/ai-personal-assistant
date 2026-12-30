import { describe, expect, it } from "vitest";
import { enqueue } from "@/lib/jobs/queue";
import {
  readOpsSummary,
  readTenantOpsSummary,
  type OpsAlert,
} from "@/lib/ops/alerts";
import { requestWake } from "@/lib/wakes";
import { setUpWorld } from "../support/world";

const world = setUpWorld();

describe("ops observability alerts", () => {
  it("emits owner_check_refused, silent_reminder, and job_failed alerts without PII", async () => {
    const alerts: OpsAlert[] = [];
    world.app.onAlert = (alert) => alerts.push(alert);

    const maya = await world.addPerson({ name: "Maya" });
    await maya.text("Hi");

    // 1. Refused owner check
    world.stub.faults.reads = "error";
    await maya.call("memory_search", {});
    world.stub.faults.reads = undefined;
    expect(alerts).toContainEqual({
      kind: "owner_check_refused",
      tenantId: maya.tenantId,
      tool: "memory_search",
      reason: "read_failed",
    });

    // 2. Silent reminder wake (miss both wake attempts)
    world.stub.faults.missWakes = 2;
    await world.app.db.tenant(maya.tenantId, (tx) =>
      requestWake(tx, maya, {
        instruction: "Send reminder.",
        now: world.now,
      }),
    );
    await world.settle();
    for (let i = 0; i < 16; i++) {
      world.pass(10_000);
      await world.settle();
    }
    expect(
      alerts.some(
        (a) =>
          a.kind === "silent_reminder" &&
          a.tenantId === maya.tenantId &&
          a.status === "silent",
      ),
    ).toBe(true);

    // 3. Permanently failed job (fail stop_instance 5 times)
    world.stub.faults.failStops = 10;
    await world.app.db.system((tx) =>
      enqueue(tx, {
        kind: "stop_instance",
        tenantId: maya.tenantId,
        payload: {
          connectionId: maya.connectionId,
          agentId: maya.sentAgentId,
          instanceId: world.stub.instances(maya.sentAgentId)[0]!.id,
        },
        runAt: world.now,
        dedupeKey: `ops-fail-${crypto.randomUUID()}`,
      }),
    );
    for (let i = 0; i < 6; i++) {
      await world.runJobs();
      world.pass(120_000);
    }
    expect(
      alerts.some(
        (a) =>
          a.kind === "job_failed" &&
          a.jobKind === "stop_instance" &&
          a.tenantId === maya.tenantId,
      ),
    ).toBe(true);

    const summary = await readOpsSummary(world.app.db, world.now);
    expect(summary.failedJobs24h).toBeGreaterThanOrEqual(1);

    const tenantSummary = await readTenantOpsSummary(
      world.app.db,
      maya.tenantId,
      world.now,
    );
    expect(tenantSummary.refusedOwnerChecks24h).toBeGreaterThanOrEqual(1);
    expect(tenantSummary.silentWakes24h).toBeGreaterThanOrEqual(1);

    world.app.onAlert = undefined;
  });
});
