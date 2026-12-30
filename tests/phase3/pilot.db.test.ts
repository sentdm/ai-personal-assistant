import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import {
  decideWebApproval,
  listPendingWebApprovals,
} from "@/lib/approvals/web";
import { createSession, resolveSession } from "@/lib/auth/session";
import { readCredential, saveCredential } from "@/lib/credentials";
import {
  agents,
  authUser,
  fakeEmails,
  jobs,
  memories,
  senderProfiles,
  tenants,
  users,
  waitlist,
} from "@/lib/db/schema";
import { connectionById, connectionByToken } from "@/lib/mcp/connections";
import { loadAgentDefinition } from "@/lib/provisioning/agent-definition";
import { COOLING_OFF_MS } from "@/lib/provisioning/profile-pool";
import { isAgentReady, signupForPilot } from "@/lib/provisioning/signup";
import type { OpsAlert } from "@/lib/ops/alerts";
import { teardownTenant } from "@/lib/provisioning/teardown";
import { newPhone, setUpWorld } from "../support/world";

const world = setUpWorld();
const APP_URL = "https://app.test";

beforeEach(async () => {
  await world.app.db.system(async (tx) => {
    await tx.delete(senderProfiles);
    await tx.delete(waitlist);
  });
});

const profileRows = () =>
  world.app.db.system((tx) => tx.select().from(senderProfiles));

const signUp = (name: string) =>
  signupForPilot(world.app, { phone: newPhone(), name, appUrl: APP_URL });

describe("phase 3 pilot: profile pool and signup", () => {
  it("prevents concurrent signups from sharing a profile", async () => {
    const ready = [await world.addProfile(), await world.addProfile()];
    const results = await Promise.all(
      ["Alice", "Bob", "Cara", "Dana"].map(signUp),
    );
    const winners = results.filter((r) => r.status === "provisioning");
    expect(winners.map((w) => w.senderNumber).sort()).toEqual(
      ready.map((p) => p.phone).sort(),
    );
    expect(results.filter((r) => r.status === "waitlisted")).toHaveLength(2);
    const tenantOf = new Map(winners.map((w) => [w.senderNumber, w.tenantId]));
    for (const row of await profileRows())
      expect(row).toMatchObject({
        status: "reserved",
        tenantId: tenantOf.get(row.phone!),
      });

    const queued = await world.app.db.system((tx) =>
      tx.select().from(waitlist),
    );
    expect(queued).toHaveLength(2);
  });

  it("provisions one live agent with a $10 cap via the background job", async () => {
    const { sentProfileId, phone } = await world.addProfile();
    const signup = await signUp("Dana");
    if (signup.status !== "provisioning") throw new Error("No profile.");
    await world.settle();

    const jobRows = await world.app.db.system((tx) =>
      tx.select().from(jobs).where(eq(jobs.tenantId, signup.tenantId)),
    );
    expect(jobRows[0]).toMatchObject({
      kind: "provision_agent",
      status: "done",
      lastError: null,
    });

    const [agentRow] = await world.app.db.system((tx) =>
      tx.select().from(agents).where(eq(agents.tenantId, signup.tenantId)),
    );
    expect(agentRow).toMatchObject({
      status: "active",
      sentAccountId: sentProfileId,
    });
    const agent = world.stub.agents.find(
      (a) => a.id === agentRow!.sentAgentId,
    )!;
    expect(agent).toMatchObject({
      ...{ profileId: sentProfileId, number: phone },
      ...{ status: "live", capUsd: 10 },
    });
    // It started from the template, and kept none of the template's own instructions.
    const { basics, skills } = loadAgentDefinition(world.app.tools);
    expect(agent.definition).toMatchObject({ basics, skills });

    expect(await profileRows()).toMatchObject([{ status: "assigned" }]);
  });

  it("stays reserved and finishes later when setup is cut off", async () => {
    await world.addProfile();
    const signup = await signUp("Dana");
    if (signup.status !== "provisioning") throw new Error("No profile.");
    world.stub.faults.ignoreCap = true;
    await world.settle();
    expect(await profileRows()).toMatchObject([
      { status: "reserved", tenantId: signup.tenantId },
    ]);
    expect(await isAgentReady(world.app, [signup.tenantId])).toBe(false);
    world.stub.faults.ignoreCap = false;
    world.pass(60 * 60_000);
    await world.settle();
    expect(await isAgentReady(world.app, [signup.tenantId])).toBe(true);
    expect(await profileRows()).toMatchObject([{ status: "assigned" }]);
  });

  it("gives someone who deleted their account a new, working agent", async () => {
    await world.addProfile();
    await world.addProfile();
    const authUserId = randomUUID();
    await world.app.db.system((tx) =>
      tx.insert(authUser).values({
        id: authUserId,
        name: "Dana",
        email: `${authUserId}@example.com`,
      }),
    );
    const dana = {
      ...{ phone: newPhone(), name: "Dana" },
      ...{ authUserId, appUrl: APP_URL },
    };

    const first = await signupForPilot(world.app, dana);
    if (first.status !== "provisioning") throw new Error("No profile.");
    expect(first.ready).toBe(false);
    await world.settle();
    expect(await isAgentReady(world.app, [first.tenantId])).toBe(true);
    await teardownTenant(world.app, { tenantId: first.tenantId });
    expect(await isAgentReady(world.app, [first.tenantId])).toBe(false);

    const second = await signupForPilot(world.app, dana);
    if (second.status !== "provisioning") throw new Error("No profile.");
    expect(second.tenantId).not.toBe(first.tenantId);
    expect(second.userId).toBe(first.userId);
    expect(second.ready).toBe(false);
    // A new number too. The old one still belongs to the profile that is cooling off.
    expect(second.senderNumber).not.toBe(first.senderNumber);
    await world.settle();
    expect(await isAgentReady(world.app, [second.tenantId])).toBe(true);

    const seen = await world.app.db.system(async (tx) => ({
      agents: await tx
        .select({ id: agents.id, status: agents.status })
        .from(agents)
        .where(eq(agents.tenantId, second.tenantId)),
      tenants: await tx
        .select({ id: tenants.id, status: tenants.status })
        .from(tenants)
        .where(eq(tenants.userId, second.userId)),
      user: await tx.select().from(users).where(eq(users.id, second.userId)),
    }));
    expect(seen.agents).toMatchObject([{ status: "active" }]);
    expect(seen.user).toMatchObject([{ status: "active", authUserId }]);
    expect(seen.tenants).toHaveLength(2);
    expect(seen.tenants).toContainEqual({
      id: first.tenantId,
      status: "revoked",
    });
    // Access works again end to end, and signing up once more changes nothing.
    expect(
      await connectionById(world.app.db, seen.agents[0]!.id),
    ).toMatchObject({ tenantId: second.tenantId });
    expect(await signupForPilot(world.app, dana)).toMatchObject({
      tenantId: second.tenantId,
      ready: true,
    });
  });

  it("lets a login that deleted its account sign up with another phone", async () => {
    await world.addProfile();
    await world.addProfile();
    const authUserId = randomUUID();
    await world.app.db.system((tx) =>
      tx.insert(authUser).values({
        id: authUserId,
        name: "Eli",
        email: `${authUserId}@example.com`,
      }),
    );
    const eli = { name: "Eli", authUserId, appUrl: APP_URL };

    const first = await signupForPilot(world.app, {
      ...eli,
      phone: newPhone(),
    });
    if (first.status !== "provisioning") throw new Error("No profile.");
    await world.settle();
    await teardownTenant(world.app, { tenantId: first.tenantId });

    const second = await signupForPilot(world.app, {
      ...eli,
      phone: newPhone(),
    });
    if (second.status !== "provisioning") throw new Error("No profile.");
    expect(second.userId).not.toBe(first.userId);
    await world.settle();
    expect(await isAgentReady(world.app, [second.tenantId])).toBe(true);
  });
});

describe("phase 3 pilot: teardown and D6 web approvals", () => {
  it("tears down a user completely, cools their profile, and leaves other tenants working", async () => {
    const maya = await world.addPerson({ name: "Maya" });
    const sam = await world.addPerson({ name: "Sam" });
    const { number: sender } = world.stub.profile(maya.accountId).numbers[0]!;

    const session = await createSession(world.app.db, maya.userId, world.now);
    await saveCredential(world.app, maya.tenantId, {
      provider: "google",
      refreshToken: "refresh-token-maya",
      scope: "calendar",
    });
    await maya.text("Hi");
    await maya.call("memory_save", { text: "Maya secret note" });
    await sam.text("Hi");
    await sam.call("memory_save", { text: "Sam private note" });

    const torn = await teardownTenant(world.app, { tenantId: maya.tenantId });
    expect(torn.deletedAgentId).toBe(maya.sentAgentId);
    expect(torn.coolingNumber).toBe(sender);
    expect(world.stub.agents.map((a) => a.id)).not.toContain(maya.sentAgentId);

    // Zero working credentials remain for Maya.
    expect(await connectionByToken(world.app.db)(maya.token)).toBeUndefined();
    expect(
      await resolveSession(world.app.db, session.token, world.now),
    ).toBeUndefined();
    expect(
      await readCredential(world.app, maya.tenantId, "google"),
    ).toBeUndefined();
    const mayaMemories = await world.app.db.tenant(maya.tenantId, (tx) =>
      tx.select().from(memories),
    );
    expect(mayaMemories).toHaveLength(0);

    // Her profile is never handed out again, not even after it has cooled off.
    expect((await signUp("Early")).status).toBe("waitlisted");
    world.pass(COOLING_OFF_MS + 1_000);
    expect((await signUp("Later")).status).toBe("waitlisted");

    // Sam is completely unaffected.
    const samMem = await sam.call("memory_search", {});
    expect(samMem.text).toContain("Sam private note");
  });

  it("reminds an operator every day until the profile is deleted", async () => {
    const maya = await world.addPerson({ name: "Maya" });
    const profileRowId = (await profileRows())[0]!.id;
    const alerts: OpsAlert[] = [];
    world.app.onAlert = (alert) => {
      if (alert.tenantId === maya.tenantId) alerts.push(alert);
    };
    const due = (daysOverdue: number) => ({
      kind: "profile_deletion_due",
      ...{ tenantId: maya.tenantId, profileRowId, daysOverdue },
    });
    try {
      await teardownTenant(world.app, { tenantId: maya.tenantId });
      // Doing it twice must neither lose the reminder nor add one.
      await teardownTenant(world.app, { tenantId: maya.tenantId });
      await world.settle();
      expect(alerts).toEqual([]);
      world.pass(COOLING_OFF_MS);
      await world.settle();
      expect(alerts).toEqual([due(0)]);
      world.pass(COOLING_OFF_MS);
      await world.settle();
      expect(alerts).toEqual([due(0), due(1)]);

      await world.app.db.system((tx) =>
        tx
          .update(senderProfiles)
          .set({ status: "deleted", phone: null, apiKey: null }),
      );
      world.pass(3 * COOLING_OFF_MS);
      await world.settle();
      expect(alerts).toHaveLength(2);
    } finally {
      delete world.app.onAlert;
    }
  });

  it("removes a half-made agent when setup never finished", async () => {
    await world.addProfile();
    const signup = await signUp("Dana");
    if (signup.status !== "provisioning") throw new Error("No profile.");
    world.stub.faults.ignoreCap = true;
    await world.settle();
    const [profile] = await profileRows();
    const left = () =>
      world.stub.agents.filter((a) => a.profileId === profile!.sentProfileId);
    expect(left()).toHaveLength(1);
    await teardownTenant(world.app, { tenantId: signup.tenantId });
    expect(left()).toHaveLength(0);
    expect(await profileRows()).toMatchObject([{ status: "cooling" }]);
  });

  it("approves a saved action via the D6 web path once, blocking cross-tenant and duplicate approvals", async () => {
    const maya = await world.addPerson({ name: "Maya" });
    const sam = await world.addPerson({ name: "Sam" });
    await maya.text("Hi");
    await sam.text("Hi");

    const proposed = await maya.call("email_send", {
      to: ["lena@example.com"],
      subject: "Q1 Budget",
      body: "Approved.",
    });
    expect(proposed.isError).toBe(false);

    const pending = await listPendingWebApprovals(world.app, maya.tenantId);
    expect(pending).toHaveLength(1);
    expect(pending[0]!.tool).toBe("email_send");
    expect(pending[0]!.summary).toContain("lena@example.com");

    // Cross-tenant attempt fails closed.
    const cross = await decideWebApproval(world.app, {
      tenantId: sam.tenantId,
      actionId: pending[0]!.actionId,
      decision: "approve",
    });
    expect(cross).toEqual({ ok: false, reason: "not_found_or_settled" });

    // Owner approves once.
    const first = await decideWebApproval(world.app, {
      tenantId: maya.tenantId,
      actionId: pending[0]!.actionId,
      decision: "approve",
    });
    expect(first).toEqual({ ok: true, status: "approved" });

    // Duplicate click fails cleanly without a second send.
    const duplicate = await decideWebApproval(world.app, {
      tenantId: maya.tenantId,
      actionId: pending[0]!.actionId,
      decision: "approve",
    });
    expect(duplicate).toEqual({ ok: false, reason: "not_found_or_settled" });

    await world.settle();
    const sent = await world.app.db.tenant(maya.tenantId, (tx) =>
      tx.select().from(fakeEmails).where(eq(fakeEmails.folder, "sent")),
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]!.subject).toBe("Q1 Budget");
  });

  it("won't show or give one login's assistant to another", async () => {
    await world.addProfile();
    await world.addProfile();
    const login = async () => {
      const id = randomUUID();
      await world.app.db.system((tx) =>
        tx
          .insert(authUser)
          .values({ id, name: "Fay", email: `${id}@example.com` }),
      );
      return { name: "Fay", authUserId: id, appUrl: APP_URL };
    };
    const [fay, other] = [await login(), await login()];
    const phone = newPhone();
    const first = await signupForPilot(world.app, { ...fay, phone });
    expect(first.status).toBe("provisioning");

    const refused = { status: "in_use" };
    expect(await signupForPilot(world.app, { ...other, phone })).toEqual(
      refused,
    );
    expect(
      await signupForPilot(world.app, { ...fay, phone: newPhone() }),
    ).toEqual(refused);
    expect(
      (await profileRows()).filter((row) => row.status === "available"),
    ).toHaveLength(1);
    // The same login and phone still get the same assistant back.
    expect(await signupForPilot(world.app, { ...fay, phone })).toMatchObject({
      status: "provisioning",
      senderNumber: first.status === "provisioning" && first.senderNumber,
    });
  });
});
