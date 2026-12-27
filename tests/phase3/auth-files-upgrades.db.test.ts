import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { getAuth } from "@/lib/auth/better-auth";
import { resolveWebAccount } from "@/lib/auth/session";
import { agents, users } from "@/lib/db/schema";
import { DEFAULT_FILE_TTL_MS, readFileByLink } from "@/lib/files/store";
import { teardownTenant } from "@/lib/provisioning/teardown";
import {
  createAgentRelease,
  pauseRelease,
  rollbackRelease,
  rolloutRelease,
} from "@/lib/provisioning/upgrades";
import { setUpWorld } from "../support/world";

const world = setUpWorld();
const AUTH_SECRET = "test-better-auth-secret-at-least-32-chars-long";

describe("phase 3: self-hosted Better Auth", () => {
  it("signs up via Better Auth, resolves linked pilot user, and invalidates session on teardown", async () => {
    const maya = await world.addPerson({ name: "Maya" });
    const auth = getAuth(world.app.db, {
      secret: AUTH_SECRET,
      baseURL: "https://app.test",
    });

    const signUpRes = await auth.api.signUpEmail({
      asResponse: true,
      body: {
        name: "Maya",
        email: "maya@example.com",
        password: "strong-password-123",
      },
    });
    expect(signUpRes.status).toBe(200);
    const setCookie = signUpRes.headers.get("set-cookie");
    expect(setCookie).toBeTruthy();

    const payload = (await signUpRes.json()) as { user: { id: string } };
    await world.app.db.system((tx) =>
      tx
        .update(users)
        .set({ authUserId: payload.user.id })
        .where(eq(users.id, maya.userId)),
    );

    // Extract cookie pair and verify Better Auth session directly via API.
    const cookieHeader = setCookie!.split(";")[0]!;
    const baSession = await auth.api.getSession({
      headers: new Headers({ cookie: cookieHeader }),
    });
    expect(baSession?.user.id).toBe(payload.user.id);

    // Teardown wipes Better Auth sessions immediately.
    await teardownTenant(world.app, { tenantId: maya.tenantId });
    const afterTeardown = await auth.api.getSession({
      headers: new Headers({ cookie: cookieHeader }),
    });
    expect(afterTeardown).toBeNull();

    // Unauthenticated header returns undefined cleanly.
    expect(
      await resolveWebAccount(world.app.db, new Headers(), world.now),
    ).toBeUndefined();
  });
});

describe("phase 3: PDF file creation and expiring download links", () => {
  it("creates a valid PDF via file_create, serves it before expiry, and blocks bad or expired tokens", async () => {
    const maya = await world.addPerson({ name: "Maya" });
    await maya.text("Hi");

    const answer = await maya.call("file_create", {
      title: "Trip Plan",
      body: "Flight departs at 9am.\nHotel check-in at 3pm.",
      filename: "trip-plan.pdf",
    });
    expect(answer.isError).toBe(false);
    const match = /\/api\/files\/([\w-]+)\?token=([\w-]+)/.exec(answer.text);
    expect(match).not.toBeNull();
    const [, fileId, token] = match!;

    // Wrong token fails closed.
    expect(
      await readFileByLink(world.app, { fileId: fileId!, token: "wrong" }),
    ).toBeUndefined();

    // Valid token returns a real PDF 1.4 document.
    const file = await readFileByLink(world.app, {
      fileId: fileId!,
      token: token!,
    });
    expect(file?.filename).toBe("trip-plan.pdf");
    expect(file?.mimeType).toBe("application/pdf");
    const pdfText = file!.bytes.toString("ascii");
    expect(pdfText.startsWith("%PDF-1.4\n")).toBe(true);
    expect(pdfText).toContain("Trip Plan");
    expect(pdfText).toContain("Flight departs at 9am.");
    expect(pdfText.trimEnd().endsWith("%%EOF")).toBe(true);

    // Expired link fails closed.
    world.pass(DEFAULT_FILE_TTL_MS + 1_000);
    expect(
      await readFileByLink(world.app, { fileId: fileId!, token: token! }),
    ).toBeUndefined();
  });
});

describe("phase 3: staged agent upgrades with pause and rollback", () => {
  it("rolls out to canary subset, honors pause, and rolls back cleanly", async () => {
    const a1 = await world.addPerson({ name: "Alpha" });
    const a2 = await world.addPerson({ name: "Beta" });
    const a3 = await world.addPerson({ name: "Gamma" });

    const release = await createAgentRelease(world.app.db, {
      versionTag: "v2-canary",
      canaryCount: 1,
      definition: {
        basics: {
          goal: "Upgraded v2 goal text.",
          mode: "reactive",
          decisions: "auto",
        },
      },
    });

    const canary = await rolloutRelease(world.app, release.id, {
      stage: "canary",
    });
    expect(canary.upgraded).toHaveLength(1);
    expect(canary.failed).toHaveLength(0);

    const [upgradedRow] = await world.app.db.system((tx) =>
      tx
        .select({ sentAgentId: agents.sentAgentId })
        .from(agents)
        .where(eq(agents.id, canary.upgraded[0]!)),
    );
    const upgradedSentId = upgradedRow!.sentAgentId;
    const untouchedSentId = [a1, a2, a3].find(
      (a) => a.sentAgentId !== upgradedSentId,
    )!.sentAgentId;
    const beforeGoal = (await world.app.sent.agents.get(untouchedSentId)).basics
      ?.goal;

    expect((await world.app.sent.agents.get(upgradedSentId)).basics?.goal).toBe(
      "Upgraded v2 goal text.",
    );
    expect(
      (await world.app.sent.agents.get(untouchedSentId)).basics?.goal,
    ).not.toBe("Upgraded v2 goal text.");

    // Pausing prevents further rollout.
    await pauseRelease(world.app.db, release.id, world.now);
    await expect(
      rolloutRelease(world.app, release.id, { stage: "all" }),
    ).rejects.toThrow(/paused/);

    // Rolling back restores the upgraded canary agent.
    const rolled = await rollbackRelease(world.app, release.id);
    expect(rolled.rolledBack).toEqual(canary.upgraded);
    expect(rolled.failed).toHaveLength(0);
    expect((await world.app.sent.agents.get(upgradedSentId)).basics?.goal).toBe(
      beforeGoal ?? null,
    );
  });
});
