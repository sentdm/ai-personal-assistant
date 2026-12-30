import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { senderProfiles } from "@/lib/db/schema";
import { handleWorkerRequest } from "@/lib/jobs/worker-route";
import { ProfileKeyError } from "@/lib/profile-clients";
import {
  checkWaitingProfiles,
  COOLING_OFF_MS,
  profileKeyFor,
  releaseProfile,
} from "@/lib/provisioning/profile-pool";
import { SentClient } from "@/lib/sent/client";
import {
  campaignProblems,
  CAMPAIGN_NUMBERS,
  deleteExpired,
  fillPool,
  readSlots,
  readTerms,
  saveTemplate,
  type Operator,
} from "../../scripts/phase4/pool";
import { setUpWorld } from "../support/world";

/** Set before anything reads the environment, which is read once. */
const { CRON_SECRET } = vi.hoisted(() => {
  const CRON_SECRET = "only-for-this-test";
  Object.assign(process.env, { CRON_SECRET });
  return { CRON_SECRET };
});

const world = setUpWorld();
const { stub } = world;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const PROTECTED_NUMBER = "+14155550198";

const lines: string[] = [];
const operator = (change: Partial<Operator> = {}): Operator => ({
  ...{ db: world.app.db, vault: world.app.vault },
  org: world.client(stub.orgKey),
  connect: (key) => world.client(key),
  now: () => world.now,
  log: (line) => lines.push(line),
  protectedNumbers: [PROTECTED_NUMBER],
  ...change,
});
const config = () => ({
  campaignId: stub.campaigns[0]?.id,
  templateId: world.app.agentTemplateId,
});
const fill = (count: number, change?: Partial<Operator>) =>
  fillPool(operator(change), { ...config(), count });

/** The organization's client, with creates that go through `send`. */
const orgWith = (
  send: (request: Request) => Promise<Response>,
): Partial<Operator> => ({
  org: new SentClient({
    ...{ apiKey: stub.orgKey, baseUrl: "http://127.0.0.1:9" },
    fetch: (url, init) => {
      const request = new Request(url, init);
      return request.method === "POST" ? send(request) : stub.handle(request);
    },
  }),
});
const losesAnswers = orgWith(async (request) => {
  await stub.handle(request);
  throw new TypeError("socket hang up");
});
const refuses = (status: number, code: string) =>
  orgWith(async () =>
    Response.json(
      { success: false, error: { code, message: "No." } },
      { status },
    ),
  );

const rows = () =>
  world.app.db.system((tx) =>
    tx.select().from(senderProfiles).orderBy(senderProfiles.createdAt),
  );
const statuses = async () => (await rows()).map((r) => r.status);
/** Profiles on Sent that this test made. */
let before = 0;
const made = () => stub.profiles.slice(before);

beforeEach(async () => {
  await world.app.db.system((tx) => tx.delete(senderProfiles));
  before = stub.profiles.length;
  lines.length = 0;
  stub.orgNumbers.length = 0;
  stub.campaigns.splice(0, Infinity, { id: randomUUID(), status: "ACTIVE" });
});

describe("the check before filling", () => {
  it("passes for one ACTIVE campaign and the organization's template", async () => {
    expect(await campaignProblems(operator(), config())).toEqual([]);
    expect(await readTerms(operator())).toEqual([
      "Fee: Number: $1.5 MONTHS (charged on ACTIVATION)",
      "Time to go live: 1 to 3 DAYS.",
    ]);
  });

  it("says so when Sent lists no fee, as it did on 2026-12-30", async () => {
    const org = new SentClient({
      ...{ apiKey: stub.orgKey, baseUrl: "http://127.0.0.1:9" },
      fetch: async () =>
        Response.json({
          success: true,
          data: { number_types: [{ type: "TEN_DLC", fees: [], eta: null }] },
        }),
    });
    expect(await readTerms({ org })).toEqual([
      "Fee: Sent lists none for a US 10DLC number. Ask before buying.",
      "Time to go live: Sent doesn't say.",
    ]);
  });

  it("names the campaign and templates to choose from", async () => {
    const { campaignId, templateId } = config();
    const problems = await campaignProblems(operator(), {});
    expect(problems[0]).toContain(campaignId);
    expect(problems[1]).toContain(templateId);
  });

  it("counts slots without our database, except for deleted profiles", async () => {
    await fill(1);
    const { org } = operator();
    expect(await readSlots({ org })).toEqual({
      ...(await readSlots(operator())),
      deleted: 0,
    });
  });

  it.each<[string, () => object, RegExp]>([
    [
      "there is no campaign",
      () => (stub.campaigns.splice(0), { campaignId: randomUUID() }),
      /no 10DLC campaign of its own/,
    ],
    [
      "there are two",
      () => (stub.campaigns.push({ id: "c2", status: "REVIEW" }), {}),
      /has 2 campaigns \(ACTIVE, REVIEW\)/,
    ],
    [
      "it isn't the one we expect",
      () => ({ campaignId: randomUUID() }),
      /isn't the organization's campaign/,
    ],
    [
      "nobody said which one to expect",
      () => ({ campaignId: undefined }),
      /SENT_CAMPAIGN_ID isn't set/,
    ],
    [
      "it isn't approved",
      () => ((stub.campaigns[0]!.status = "REVIEW"), {}),
      /is REVIEW, not ACTIVE/,
    ],
    [
      "the template is missing",
      () => ({ templateId: randomUUID() }),
      /isn't one of the organization's agent templates/,
    ],
    [
      "no template is set",
      () => ({ templateId: undefined }),
      /SENT_AGENT_TEMPLATE_ID isn't set/,
    ],
  ])("stops the fill when %s", async (_, change, reason) => {
    const options = {
      ...{ ...config(), ...change(), count: 1 },
    };
    await expect(fillPool(operator(), options)).rejects.toThrow(reason);
    expect(made()).toHaveLength(0);
    expect(await rows()).toHaveLength(0);
  });
});

describe("filling the pool", () => {
  it("makes profiles that each have their own number and key", async () => {
    expect(await fill(2)).toEqual({ ready: 2, waiting: [] });
    const saved = await rows();
    expect(saved.map((r) => r.status)).toEqual(["available", "available"]);
    expect(new Set(saved.map((r) => r.phone)).size).toBe(2);
    for (const row of saved) {
      const profile = stub.profile(row.sentProfileId!);
      // Encrypted, and readable only with this row's own name.
      expect(row.apiKey).not.toContain(profile.apiKey);
      const { vault } = world.app;
      expect(vault.decrypt(row.apiKey!, profileKeyFor(row.id))).toBe(
        profile.apiKey,
      );
      expect(() =>
        vault.decrypt(row.apiKey!, profileKeyFor(randomUUID())),
      ).toThrow();
      expect(profile.name).toBe(`Assistant ${row.id}`);
      expect(lines.join()).not.toContain(profile.apiKey);
      expect(lines.join()).not.toContain(row.phone);
    }
  });

  it("never goes past the campaign's 49 numbers", async () => {
    const { profiles } = await readSlots(operator());
    // The organization's own numbers use up slots too.
    stub.orgNumbers.push(
      ...Array.from({ length: CAMPAIGN_NUMBERS - profiles - 1 }, () => "n"),
    );
    expect(await readSlots(operator())).toMatchObject({ free: 1 });
    await expect(fill(2)).rejects.toThrow(/room for 1 more/);
    expect(made()).toHaveLength(0);
    expect(await fill(1)).toMatchObject({ ready: 1 });
    await expect(fill(1)).rejects.toThrow(/room for 0 more/);
  });

  it("leaves a number that is late to the server, and doesn't buy another", async () => {
    stub.faults.numberReads = 3;
    const { ready, waiting } = await fill(1);
    expect(ready).toBe(0);
    expect(waiting).toEqual([
      { rowId: expect.any(String), why: "Its number is PROVISIONING." },
    ]);
    expect(await statuses()).toEqual(["provisioning"]);
    expect(await fill(1)).toMatchObject({ ready: 0 });
    expect(made()).toHaveLength(1);
    // The server has no organization key, only this profile's own.
    expect(await checkWaitingProfiles(world.app)).toMatchObject({ ready: 0 });
    expect(await checkWaitingProfiles(world.app)).toEqual({
      ...{ ready: 1, waiting: [] },
    });
    expect(await statuses()).toEqual(["available"]);
    expect((await rows())[0]!.phone).toBe(made()[0]!.numbers[0]!.number);
  });

  it("gets the key back after a lost answer, and doesn't buy a second number", async () => {
    await expect(fill(1, losesAnswers)).rejects.toThrow(/did not complete/);
    expect(await statuses()).toEqual(["creating"]);
    // Neither of these says the profile doesn't exist.
    await expect(fill(1, refuses(429, "RATE_001"))).rejects.toThrow(/429/);
    await expect(fill(1, refuses(403, "AUTH_004"))).rejects.toThrow(/403/);
    expect(await statuses()).toEqual(["creating"]);

    expect(await fill(1)).toMatchObject({ ready: 1 });
    expect(made()).toHaveLength(1);
    const [row] = await rows();
    expect(row!.sentProfileId).toBe(made()[0]!.id);
  });

  it("gives up on a key it can no longer get back, and deletes that profile", async () => {
    await expect(fill(1, losesAnswers)).rejects.toThrow();
    world.pass(DAY);
    stub.forgetAnswers();
    expect(await fill(1)).toMatchObject({ ready: 1 });
    expect((await statuses()).sort()).toEqual(["available", "failed"]);
    const [lost, good] = made();
    expect(await deleteExpired(operator(), { live: true })).toEqual({
      ...{ deleted: [lost!.id], refused: [] },
    });
    expect([lost!.deleted, good!.deleted]).toEqual([true, false]);
  });

  it("forgets a create that Sent never got", async () => {
    const down = orgWith(async () => {
      throw new TypeError("down");
    });
    await expect(fill(1, down)).rejects.toThrow();
    world.pass(DAY);
    expect(await fill(0)).toEqual({ ready: 0, waiting: [] });
    expect(await rows()).toHaveLength(0);
  });

  it("forgets a create that Sent refused", async () => {
    await expect(fill(1, refuses(402, "BUSINESS_001"))).rejects.toThrow(/402/);
    expect(await rows()).toHaveLength(0);
  });

  it("says so if Sent makes a second profile instead of repeating its answer", async () => {
    await expect(fill(1, losesAnswers)).rejects.toThrow();
    stub.forgetAnswers();
    expect(await fill(1)).toMatchObject({ ready: 1 });
    expect(made()).toHaveLength(2);
    expect(lines.join()).toContain(`Delete ${made()[0]!.id} by hand`);
  });

  it("keeps back a profile that isn't safe to hand out", async () => {
    stub.faults.numberReads = 1;
    await fill(3);
    const [extra, protectedOne, swapped] = made();
    stub.addNumber(extra!.id);
    protectedOne!.numbers[0]!.number = PROTECTED_NUMBER;
    stub.faults.numberReads = 0;
    const somebody = await world.addPerson({ name: "Maya" });
    const { apiKey } = stub.profile(somebody.accountId);
    const { ready, waiting } = await fill(3, {
      connect: (key) => world.client(key === swapped!.apiKey ? apiKey : key),
    });
    expect(ready).toBe(0);
    expect(waiting.map((w) => w.why).sort()).toEqual([
      "It has a protected number.",
      "It has more than one number.",
      "The key belongs to another profile.",
    ]);
    protectedOne!.numbers[0]!.number = "+19905550199";
  });
});

describe("the server's check on late numbers", () => {
  const cron = async () => {
    const response = await handleWorkerRequest(
      world.app,
      new Request("https://app.test/api/cron/worker", {
        headers: { authorization: `Bearer ${CRON_SECRET}` },
      }),
    );
    expect(response.status).toBe(200);
    return (await response.json()) as { pool: object };
  };

  it("runs with the scheduled jobs, on a few profiles at a time", async () => {
    stub.faults.numberReads = 1;
    await fill(12);
    expect(await cron()).toMatchObject({ pool: { ready: 10, waiting: 0 } });
    expect(await cron()).toMatchObject({ pool: { ready: 2, waiting: 0 } });
    expect(await cron()).toMatchObject({ pool: { ready: 0, waiting: 0 } });
  });

  it("keeps the others going when Sent fails for one", async () => {
    stub.faults.numberReads = 1;
    await fill(2);
    const [broken] = made();
    const { apiKey } = broken!;
    Object.assign(broken!, { apiKey: "changed" });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await cron()).toMatchObject({ pool: { ready: 1, waiting: 1 } });
    const logged = log.mock.calls.map(([line]) => String(line));
    log.mockRestore();
    expect(logged).toEqual([
      expect.stringMatching(
        /^\{"type":"pool\.check","ready":1,"waiting":\{"Sent refused: 401[^"]*":1\}\}$/,
      ),
    ]);
    Object.assign(broken!, { apiKey });
    expect(await cron()).toMatchObject({ pool: { ready: 1, waiting: 0 } });
  });
});

describe("one profile's key", () => {
  it("can't reach another tenant's agent", async () => {
    const maya = await world.addPerson({ name: "Maya" });
    const sam = await world.addPerson({ name: "Sam" });
    expect(maya.accountId).not.toBe(sam.accountId);
    const { sentAgentId } = sam;
    await expect(maya.sent.agents.get(sentAgentId)).rejects.toThrow(/404/);
    await expect(
      maya.sent.instances.list(sentAgentId, { state: "waiting" }),
    ).rejects.toThrow(/404/);
    expect((await maya.sent.agents.list()).items.map((a) => a.id)).toEqual([
      maya.sentAgentId,
    ]);
  });

  it("is read only while a tenant has the profile or has just left", async () => {
    const free = await world.addProfile();
    const refused = expect.any(ProfileKeyError);
    const reach = (id: string) =>
      world.app.sentFor(id).catch((e: unknown) => e);
    expect(await reach(free.sentProfileId)).toEqual(refused);
    expect(await reach(randomUUID())).toEqual(refused);
    const maya = await world.addPerson({ name: "Maya" });
    expect(await reach(maya.accountId)).toBeInstanceOf(SentClient);
    await cool(maya.tenantId);
    expect(await reach(maya.accountId)).toBeInstanceOf(SentClient);
    world.pass(COOLING_OFF_MS);
    await deleteExpired(operator(), { live: true });
    expect(await reach(maya.accountId)).toEqual(refused);
  });
});

describe("deleting profiles", () => {
  it("takes only those that have cooled off, and only with --live", async () => {
    const [gone, stays] = [
      await world.addPerson({ name: "Maya" }),
      await world.addPerson({ name: "Sam" }),
    ];
    await world.addProfile();
    const { profiles, free } = await readSlots(operator());
    await cool(gone.tenantId);
    const run = (live: boolean) => deleteExpired(operator(), { live });
    expect(await run(true)).toEqual({ deleted: [], refused: [] });

    world.pass(COOLING_OFF_MS);
    const found = { deleted: [gone.accountId], refused: [] };
    expect(await run(false)).toEqual(found);
    expect(stub.profile(gone.accountId).deleted).toBe(false);
    expect(await run(true)).toEqual(found);
    expect(stub.profile(gone.accountId).deleted).toBe(true);
    expect(stub.profile(stays.accountId).deleted).toBe(false);
    expect(await rowOf(gone.accountId)).toMatchObject({
      ...{ status: "deleted", apiKey: null, phone: null },
    });
    expect(await run(true)).toEqual({ deleted: [], refused: [] });
    // Sent never says whether the number came off the campaign, so allow for both.
    expect(await readSlots(operator())).toMatchObject({
      ...{ profiles: profiles - 1, deleted: 1 },
      ...{ free: free + 1, freeAtWorst: free },
    });
  });

  it.each<[string, (id: string) => void, RegExp]>([
    [
      "isn't named as we name them",
      (id) => Object.assign(stub.profile(id), { name: "Another team" }),
      /name isn't/,
    ],
    [
      "has a number we don't know",
      (id) => void stub.addNumber(id),
      /number we don't know/,
    ],
    [
      "has a protected number",
      (id) => (stub.profile(id).numbers[0]!.number = PROTECTED_NUMBER),
      /protected number/,
    ],
  ])("leaves one alone that %s", async (_, change, why) => {
    const maya = await world.addPerson({ name: "Maya" });
    await cool(maya.tenantId);
    world.pass(COOLING_OFF_MS);
    change(maya.accountId);
    expect(await deleteExpired(operator(), { live: true })).toEqual({
      deleted: [],
      refused: [
        { sentProfileId: maya.accountId, why: expect.stringMatching(why) },
      ],
    });
    expect(stub.profile(maya.accountId).deleted).toBe(false);
    expect(await rowOf(maya.accountId)).toMatchObject({ status: "cooling" });
  });

  it("finishes one whose deletion was cut off", async () => {
    const maya = await world.addPerson({ name: "Maya" });
    await cool(maya.tenantId);
    world.pass(COOLING_OFF_MS);
    const { sentProfileId } = (await rowOf(maya.accountId))!;
    const org = world.client(stub.orgKey);
    await org
      .allowingDeletionOf(sentProfileId!)
      .senderProfiles.delete(sentProfileId!);
    expect((await deleteExpired(operator(), { live: true })).deleted).toEqual([
      maya.accountId,
    ]);
    expect(await rowOf(maya.accountId)).toMatchObject({ status: "deleted" });
  });
});

describe("saving a template", () => {
  it("saves the agent for the whole organization", async () => {
    const maya = await world.addPerson({ name: "Maya" });
    const templateId = await saveTemplate(operator(), {
      ...{ agentId: maya.sentAgentId, name: "Assistant" },
    });
    expect(
      await campaignProblems(operator(), { ...config(), templateId }),
    ).toEqual([]);
  });

  it.each([
    [409, "VALIDATION_001", /still writing/],
    [404, "RESOURCE_001", /can't see that agent/],
  ])("explains a %s", async (status, code, reason) => {
    await expect(
      saveTemplate(operator(refuses(status, code)), {
        ...{ agentId: randomUUID(), name: "Assistant" },
      }),
    ).rejects.toThrow(reason);
  });
});

const cool = (tenantId: string) =>
  releaseProfile(world.app.db, { tenantId, now: world.now });

async function rowOf(sentProfileId: string) {
  const [row] = await world.app.db.system((tx) =>
    tx
      .select()
      .from(senderProfiles)
      .where(eq(senderProfiles.sentProfileId, sentProfileId)),
  );
  return row;
}
