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
  phoneNumbers,
  tenants,
  users,
  waitlist,
} from "@/lib/db/schema";
import { connectionById, connectionByToken } from "@/lib/mcp/connections";
import {
  COOLING_OFF_MS,
  seedPoolNumbers,
} from "@/lib/provisioning/number-pool";
import { isAgentReady, signupForPilot } from "@/lib/provisioning/signup";
import { teardownTenant } from "@/lib/provisioning/teardown";
import { newPhone, setUpWorld } from "../support/world";

const world = setUpWorld();
const APP_URL = "https://app.test";

beforeEach(async () => {
  await world.app.db.system(async (tx) => {
    await tx.delete(phoneNumbers);
    await tx.delete(waitlist);
  });
});

describe("phase 3 pilot: number pool and signup", () => {
  it("prevents two concurrent signups from taking the last free number", async () => {
    const accountId = world.stub.accountId;
    const protectedNumber = "+14155550198";
    const onlyFree = newPhone();
    await seedPoolNumbers(
      world.app.db,
      accountId,
      [
        { phone: protectedNumber }, // automatically marked protected via configured list
        { phone: onlyFree },
      ],
      [protectedNumber],
    );

    const [first, second] = await Promise.all([
      signupForPilot(world.app, {
        phone: newPhone(),
        name: "Alice",
        accountId,
        appUrl: APP_URL,
        cap: 2,
      }),
      signupForPilot(world.app, {
        phone: newPhone(),
        name: "Bob",
        accountId,
        appUrl: APP_URL,
        cap: 2,
      }),
    ]);

    const results = [first, second];
    const winners = results.filter((r) => r.status === "provisioning");
    const waitlisted = results.filter((r) => r.status === "waitlisted");
    expect(winners).toHaveLength(1);
    expect(waitlisted).toHaveLength(1);
    expect(winners[0]!.senderNumber).toBe(onlyFree);

    // Protected number was never assigned.
    const [prot] = await world.app.db.system((tx) =>
      tx
        .select()
        .from(phoneNumbers)
        .where(eq(phoneNumbers.phone, protectedNumber)),
    );
    expect(prot?.status).toBe("protected");

    // Waitlisted user is saved in Postgres.
    const queued = await world.app.db.system((tx) =>
      tx.select().from(waitlist),
    );
    expect(queued).toHaveLength(1);
  });

  it("enforces the campaign cap including protected numbers", async () => {
    const accountId = world.stub.accountId;
    await seedPoolNumbers(world.app.db, accountId, [
      { phone: newPhone(), protected: true },
      { phone: newPhone(), protected: true },
      { phone: newPhone() }, // available in pool, but cap is already reached
    ]);

    const result = await signupForPilot(world.app, {
      phone: newPhone(),
      name: "Cara",
      accountId,
      appUrl: APP_URL,
      cap: 2,
    });
    expect(result).toEqual({ status: "waitlisted" });
  });

  it("provisions one live agent with a $10 cap via the background job", async () => {
    const accountId = world.stub.accountId;
    const sender = world.stub.numbers[0]!.number;
    await seedPoolNumbers(world.app.db, accountId, [{ phone: sender }]);

    const signup = await signupForPilot(world.app, {
      phone: newPhone(),
      name: "Dana",
      accountId,
      appUrl: APP_URL,
    });
    expect(signup.status).toBe("provisioning");
    if (signup.status !== "provisioning") return;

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
    expect(agentRow?.status).toBe("active");
    const guardrails = await world.app.sent.agents.getGuardrails(
      agentRow!.sentAgentId,
    );
    expect(guardrails.overall_spend_cap_usd).toBe(10);

    const [num] = await world.app.db.system((tx) =>
      tx.select().from(phoneNumbers).where(eq(phoneNumbers.phone, sender)),
    );
    expect(num?.status).toBe("assigned");
  });

  it("gives someone who deleted their account a new, working agent", async () => {
    const accountId = world.stub.accountId;
    const [one, two] = world.stub.numbers.map((n) => ({ phone: n.number }));
    await seedPoolNumbers(world.app.db, accountId, [one!, two!]);
    const authUserId = randomUUID();
    await world.app.db.system((tx) =>
      tx.insert(authUser).values({
        id: authUserId,
        name: "Dana",
        email: `${authUserId}@example.com`,
      }),
    );
    const dana = {
      ...{ phone: newPhone(), name: "Dana", authUserId },
      ...{ accountId, appUrl: APP_URL },
    };

    const first = await signupForPilot(world.app, dana);
    if (first.status !== "provisioning") throw new Error("No number.");
    expect(first.ready).toBe(false);
    await world.settle();
    expect(await isAgentReady(world.app, [first.tenantId])).toBe(true);
    await teardownTenant(world.app, { tenantId: first.tenantId });
    expect(await isAgentReady(world.app, [first.tenantId])).toBe(false);

    const second = await signupForPilot(world.app, dana);
    if (second.status !== "provisioning") throw new Error("No number.");
    expect(second.tenantId).not.toBe(first.tenantId);
    expect(second.userId).toBe(first.userId);
    expect(second.ready).toBe(false);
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
    const accountId = world.stub.accountId;
    const [one, two] = world.stub.numbers.map((n) => ({ phone: n.number }));
    await seedPoolNumbers(world.app.db, accountId, [one!, two!]);
    const authUserId = randomUUID();
    await world.app.db.system((tx) =>
      tx.insert(authUser).values({
        id: authUserId,
        name: "Eli",
        email: `${authUserId}@example.com`,
      }),
    );
    const eli = { name: "Eli", authUserId, accountId, appUrl: APP_URL };

    const first = await signupForPilot(world.app, {
      ...eli,
      phone: newPhone(),
    });
    if (first.status !== "provisioning") throw new Error("No number.");
    await world.settle();
    await teardownTenant(world.app, { tenantId: first.tenantId });

    const second = await signupForPilot(world.app, {
      ...eli,
      phone: newPhone(),
    });
    if (second.status !== "provisioning") throw new Error("No number.");
    expect(second.userId).not.toBe(first.userId);
    await world.settle();
    expect(await isAgentReady(world.app, [second.tenantId])).toBe(true);
  });
});

describe("phase 3 pilot: teardown and D6 web approvals", () => {
  it("tears down a user completely, cools their number, and leaves other tenants working", async () => {
    const accountId = world.stub.accountId;
    const maya = await world.addPerson({ name: "Maya" });
    const sam = await world.addPerson({ name: "Sam" });
    const sender = newPhone();
    await seedPoolNumbers(world.app.db, accountId, [{ phone: sender }]);
    await world.app.db.system((tx) =>
      tx
        .update(phoneNumbers)
        .set({ status: "assigned", tenantId: maya.tenantId })
        .where(eq(phoneNumbers.phone, sender)),
    );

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
    expect(torn.releasedNumber).toBe(sender);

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

    // Number is cooling and cannot be reserved immediately, then unlocks after COOLING_OFF_MS.
    const tooEarly = await signupForPilot(world.app, {
      phone: newPhone(),
      name: "Early",
      accountId,
      appUrl: APP_URL,
    });
    expect(tooEarly.status).toBe("waitlisted");

    world.pass(COOLING_OFF_MS + 1_000);
    const afterCooldown = await signupForPilot(world.app, {
      phone: newPhone(),
      name: "Later",
      accountId,
      appUrl: APP_URL,
    });
    expect(afterCooldown.status).toBe("provisioning");
    if (afterCooldown.status === "provisioning")
      expect(afterCooldown.senderNumber).toBe(sender);

    // Sam is completely unaffected.
    const samMem = await sam.call("memory_search", {});
    expect(samMem.text).toContain("Sam private note");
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
});
