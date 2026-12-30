import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import type { App } from "@/lib/app";
import { profileClients } from "@/lib/profile-clients";
import { SentClient } from "@/lib/sent/client";
import {
  connectAgent,
  findProvision,
  provisionAgent,
  registerUser,
  type NewAgent,
} from "../../dev/connect-agent";
import { newPhone, setUpWorld } from "../support/world";

const world = setUpWorld();
const { stub } = world;

let profileId: string;
beforeAll(async () => {
  const { tenantId } = await registerUser(world.app, someone(), randomUUID());
  ({ sentProfileId: profileId } = await world.addProfile(tenantId));
});

/** Our app, with another way to reach Sent. */
function appWith(send: typeof fetch): App {
  const { db, providers } = world.app;
  const connect = (apiKey: string) =>
    new SentClient({ apiKey, baseUrl: "http://127.0.0.1:9", fetch: send });
  return {
    ...{ ...world.app, db, providers },
    sentFor: profileClients(world.app, connect),
  };
}

type Fault = "lost-request" | "lost-answer";

/** Our app, with a connection to Sent that fails at one write and then stays down. */
function failingAt(n: number, fault: Fault) {
  let writes = 0;
  const app = appWith(async (url, init) => {
    if (writes > n) throw new TypeError("down");
    const request = new Request(url, init);
    if (request.method !== "GET" && writes++ === n) {
      writes = n + 1;
      if (fault === "lost-answer") await stub.handle(request);
      throw new TypeError("socket hang up");
    }
    return stub.handle(request);
  });
  return { app, failed: () => writes > n };
}

const agent = (change: Partial<NewAgent> = {}): NewAgent => ({
  appUrl: "https://app.test",
  accountId: profileId,
  definition: {
    name: "Instinct",
    basics: { goal: "Help.", mode: "reactive", decisions: "auto" },
    channels: {
      sender_ids: [stub.profile(profileId).numbers[0]!.number],
      numbers_on_demand: false,
      templates_on_demand: false,
    },
  },
  ...change,
});
const someone = () => ({ name: "Maya", phone: newPhone() });

async function named(key: string) {
  const { connectionId } = (await findProvision(world.app, key))!;
  return stub.agents.filter((a) =>
    String(a.definition.name).endsWith(connectionId.slice(0, 8)),
  );
}

/** Fail at the nth write, then start again. Returns false once there is no nth write. */
async function crashAt(n: number, fault: Fault, forget: boolean) {
  const [user, key] = [someone(), randomUUID()];
  const { app, failed } = failingAt(n, fault);
  await connectAgent(app, user, agent(), key).catch(() => {});
  if (!failed()) return false;
  // A day later Sent has forgotten the idempotency keys.
  if (forget) stub.forgetAnswers();
  await connectAgent(world.app, user, agent(), key);

  const [only, ...others] = await named(key);
  expect(others).toHaveLength(0);
  expect(only).toMatchObject({
    ...{ status: "live", version: 1, capUsd: 10, capPeriod: "monthly" },
    mcp: { status: "connected", granted: [...world.app.tools.keys()].sort() },
  });
  expect(only!.instances).toHaveLength(1);
  // The owner's texts reach us, and their tools work.
  const answers: string[] = [];
  await world.textAs(user.phone, only!.id, "Hi", async (turn) => {
    answers.push((await turn.call("reminder_list")).text);
  });
  expect(answers).toEqual(["No reminders are set."]);
  return true;
}

describe.each<[Fault, boolean]>([
  ["lost-request", false],
  ["lost-answer", false],
  ["lost-answer", true],
])("%s (answers forgotten: %s)", (fault, forget) => {
  it("at any write, then again: one working agent", async () => {
    let n = 0;
    while (await crashAt(n, fault, forget)) n += 1;
    // agent, cap, webhook, MCP server, grant, deploy, owner.
    expect(n).toBe(7);
  });
});

it("picks up after being cut off several times", async () => {
  const [user, key] = [someone(), randomUUID()];
  for (const n of [0, 1, 1, 2, 1])
    await connectAgent(
      failingAt(n, "lost-answer").app,
      user,
      agent(),
      key,
    ).catch(() => {});
  await connectAgent(world.app, user, agent(), key);
  expect(await named(key)).toHaveLength(1);
});

it("keeps no secret once it is done, and won't run twice", async () => {
  const [user, key] = [someone(), randomUUID()];
  await registerUser(world.app, user, key);
  const { token } = await provisionAgent(world.app, key, agent());
  const row = (await findProvision(world.app, key))!;
  expect(row).toMatchObject({
    ...{ webhookSecret: null, mcpToken: null, writeKeys: {} },
    finishedAt: expect.any(Date),
  });
  expect(JSON.stringify(row)).not.toContain(token);
  await expect(provisionAgent(world.app, key, agent())).rejects.toThrow(
    /already set up/,
  );
});

it("saves the secrets it needs to carry on encrypted", async () => {
  const [user, key] = [someone(), randomUUID()];
  await connectAgent(
    failingAt(5, "lost-request").app,
    user,
    agent(),
    key,
  ).catch(() => {});
  const row = (await findProvision(world.app, key))!;
  expect(row.webhookSecret).toMatch(/^v1\.test\./);
  expect(row.mcpToken).toMatch(/^v1\.test\./);
});

describe("refuses to deploy", () => {
  /** Runs it, and says why it stopped. The agent must still be a draft. */
  async function refusal(change: Partial<NewAgent> = {}, app = world.app) {
    const [user, key] = [someone(), randomUUID()];
    const reason = await connectAgent(app, user, agent(change), key).then(
      () => "It deployed.",
      String,
    );
    const [draft] = await named(key);
    expect(draft).toMatchObject({ status: "draft", instances: [] });
    return { reason, user, key };
  }

  it("when Sent accepts the cap but doesn't keep it", async () => {
    stub.faults.ignoreCap = true;
    const { reason, user, key } = await refusal();
    expect(reason).toMatch(/doesn't report a cap of \$10 monthly/);
    stub.faults.ignoreCap = false;
    await connectAgent(world.app, user, agent(), key);
    expect((await named(key))[0]).toMatchObject({ status: "live" });
  });

  it.each([
    { overall_spend_cap_usd: 10, overall_spend_cap_period: "total" },
    { overall_spend_cap_usd: 1000, overall_spend_cap_period: "monthly" },
    { overall_spend_cap_usd: null, overall_spend_cap_period: "monthly" },
    {},
  ])("when the cap reads %j", async (data) => {
    const app = appWith(async (url, init) =>
      (init?.method ?? "GET") === "GET" && String(url).endsWith("/guardrails")
        ? Response.json({ success: true, data })
        : stub.handle(new Request(url, init)),
    );
    const { reason } = await refusal({}, app);
    expect(reason).toMatch(/doesn't report a cap/);
  });

  it("when Sent finds other tools than ours", async () => {
    const { db, providers } = world.app;
    const tools = new Map([...world.app.tools].slice(1));
    const { reason } = await refusal(
      {},
      { ...world.app, db, providers, tools },
    );
    expect(reason).toMatch(/other tools/);
  });

  it("when Sent gave the draft another number too", async () => {
    const other = stub.addNumber(profileId);
    const app = appWith(async (url, init) => {
      const response = await stub.handle(new Request(url, init));
      if (!/\/agents\/[^/]+$/.test(String(url))) return response;
      const body = (await response.json()) as {
        data: { channels: { sender_ids: string[] } };
      };
      body.data.channels.sender_ids.push(other.sms);
      return Response.json(body);
    });
    const { reason } = await refusal({}, app);
    expect(reason).toMatch(/wrong sender_ids/);
  });

  describe("when it was made from a template", () => {
    const fromTemplate = (): Partial<NewAgent> => ({
      definition: {
        ...agent().definition,
        template_id: world.app.agentTemplateId!,
        skills: [{ id: "ours", name: "Ours", markdown: "Do this.\n" }],
      },
    });

    it("works if Sent replaces the template's goal and skills with ours", async () => {
      const [user, key] = [someone(), randomUUID()];
      await connectAgent(world.app, user, agent(fromTemplate()), key);
      expect((await named(key))[0]).toMatchObject({
        status: "live",
        definition: { basics: { goal: "Help." }, skills: [{ name: "Ours" }] },
      });
    });

    it("and Sent added our skills to the template's", async () => {
      stub.faults.mergeSkills = true;
      const { reason } = await refusal(fromTemplate());
      expect(reason).toMatch(/wrong skills\./);
    });

    it("and Sent kept the template's goal", async () => {
      const app = appWith(async (url, init) => {
        const response = await stub.handle(new Request(url, init));
        if (!String(url).endsWith("/draft")) return response;
        const body = (await response.json()) as {
          data: { basics: { goal: string } };
        };
        body.data.basics.goal = "The template's goal.";
        return Response.json(body);
      });
      const { reason } = await refusal(fromTemplate(), app);
      expect(reason).toMatch(/wrong goal\./);
    });

    it("and it brought a webhook that would send texts elsewhere", async () => {
      stub.faults.templateWebhook = true;
      const { reason } = await refusal(fromTemplate());
      expect(reason).toMatch(/wrong webhooks\./);
    });
  });

  it("when the app's address changed halfway", async () => {
    const [user, key] = [someone(), randomUUID()];
    await connectAgent(
      failingAt(3, "lost-answer").app,
      user,
      agent(),
      key,
    ).catch(() => {});
    await expect(
      connectAgent(world.app, user, agent({ appUrl: "https://b.test" }), key),
    ).rejects.toThrow(/same app address/);
    expect((await named(key))[0]).toMatchObject({ status: "draft" });
  });
});

it("won't hand one key to a second person", async () => {
  const key = randomUUID();
  await registerUser(world.app, someone(), key);
  await expect(registerUser(world.app, someone(), key)).rejects.toThrow(
    /another phone/,
  );
});
