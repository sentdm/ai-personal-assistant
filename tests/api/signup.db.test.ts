import type * as EnvModule from "@/lib/env";
import { beforeEach, expect, it, vi } from "vitest";
import { POST } from "@/app/api/signup/route";
import { SMS_CONSENT_VERSION } from "@/app/signup/sms-consent";
import { resolveWebAccount } from "@/lib/auth/session";
import { consents, jobs, senderProfiles, waitlist } from "@/lib/db/schema";
import { withApp } from "@/lib/server";
import { newPhone, setUpWorld } from "../support/world";

vi.mock("@/lib/server", () => ({ withApp: vi.fn(), drainAfter: vi.fn() }));
vi.mock("@/lib/auth/session", () => ({ resolveWebAccount: vi.fn() }));
vi.mock("@/lib/env", async (importOriginal) => ({
  ...(await importOriginal<typeof EnvModule>()),
  getEnv: () => ({ APP_BASE_URL: "https://app.test" }),
}));

const world = setUpWorld();

beforeEach(async () => {
  vi.mocked(withApp).mockImplementation((handler) => handler(world.app));
  vi.mocked(resolveWebAccount).mockResolvedValue({ name: "Sam" });
  await world.app.db.system(async (tx) => {
    await tx.delete(senderProfiles);
    await tx.delete(waitlist);
  });
});

function submit(fields: Record<string, unknown>) {
  return POST(
    new Request("https://app.test/api/signup", {
      method: "POST",
      body: JSON.stringify({ phone: newPhone(), name: "Sam", ...fields }),
    }),
  );
}

const optIn = { consentSms: true, consentVersion: SMS_CONSENT_VERSION };

it("rejects absent, unchecked or stale consent before reserving a profile or waitlisting", async () => {
  for (const fields of [
    {},
    { ...optIn, consentSms: false },
    { consentSms: true },
    { ...optIn, consentVersion: "v1" },
  ]) {
    expect((await submit(fields)).status).toBe(400);
  }
  expect(
    await world.app.db.system((tx) => tx.select().from(waitlist)),
  ).toHaveLength(0);
});

it("stores one versioned opt-in and one provisioning job across retries", async () => {
  await world.addProfile();
  const fields = { ...optIn, phone: newPhone() };
  const response = await submit(fields);
  expect(response.status).toBe(200);
  const { tenantId } = await response.json();
  expect((await submit(fields)).status).toBe(200);
  const grants = await world.app.db.tenant(tenantId, (tx) =>
    tx.select().from(consents),
  );
  expect(grants).toEqual([
    expect.objectContaining({
      channel: "sms",
      version: SMS_CONSENT_VERSION,
      grantedAt: world.now,
    }),
  ]);
  const queued = await world.app.db.system((tx) => tx.select().from(jobs));
  expect(
    queued.filter(
      (job) => job.tenantId === tenantId && job.kind === "provision_agent",
    ),
  ).toHaveLength(1);
});

it("records the disclosure and grant time even when the pool is full", async () => {
  expect(await (await submit(optIn)).json()).toEqual({ status: "waitlisted" });
  const rows = await world.app.db.system((tx) => tx.select().from(waitlist));
  expect(rows).toEqual([
    expect.objectContaining({
      consentSmsAt: world.now,
      consentVersion: SMS_CONSENT_VERSION,
    }),
  ]);
});

it("turns signups away until the organization's agent template is set", async () => {
  await world.addProfile();
  const withoutTemplate = { ...world.app, agentTemplateId: undefined };
  vi.mocked(withApp).mockImplementation((handler) => handler(withoutTemplate));
  expect((await submit(optIn)).status).toBe(503);
  const [profile] = await world.app.db.system((tx) =>
    tx.select().from(senderProfiles),
  );
  expect(profile!.status).toBe("available");
});
