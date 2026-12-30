import { createHmac, randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  handleAgentWebhook,
  webhookSecretFor,
} from "@/lib/webhooks/agent-events";
import { newPhone, setUpWorld, type Person } from "../support/world";

const world = setUpWorld();

const maya = () => world.addPerson({ name: "Maya" });

async function agentRow(person: Person) {
  const { rows } = await world.database.admin.query<{
    webhook_secret: string;
    linked_at: Date | null;
    owner_instance_id: string;
  }>("select * from agents where id = $1", [person.connectionId]);
  return rows[0]!;
}

async function jobsOf(person: Person) {
  const { rows } = await world.database.admin.query<{
    kind: string;
    payload: { instanceId: string };
  }>("select kind, payload from jobs where tenant_id = $1", [person.tenantId]);
  return rows;
}

/** A correctly signed event for one agent, with anything in it. */
async function deliver(
  person: Person,
  payload: object,
  options: {
    id?: string;
    to?: string;
    secret?: string;
    event?: string;
    at?: Date;
  } = {},
) {
  const { id = randomUUID(), to = person.connectionId } = options;
  const { event = "message.received", at = new Date() } = options;
  const { webhook_secret } = await agentRow(person);
  const secret =
    options.secret ??
    world.app.vault.decrypt(
      webhook_secret,
      webhookSecretFor(person.connectionId),
    );
  const body = JSON.stringify({
    field: event.split(".")[0],
    event,
    timestamp: at.toISOString(),
    payload: {
      account_id: person.accountId,
      sent_agent_id: person.sentAgentId,
      sent_instance_id: "i1",
      inbound_number: newPhone(),
      text: "Hi",
      ...payload,
    },
  });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac(
    "sha256",
    Buffer.from(secret.replace("whsec_", ""), "base64"),
  )
    .update(`${id}.${timestamp}.${body}`)
    .digest("base64");
  const response = await handleAgentWebhook(
    world.app,
    to,
    new Request("https://app.test/hook", {
      method: "POST",
      headers: {
        "webhook-id": id,
        "webhook-timestamp": timestamp,
        "webhook-signature": `v1,${signature}`,
      },
      body,
    }),
  );
  return response.status;
}

it("links the owner on their first text", async () => {
  const person = await maya();
  expect((await agentRow(person)).linked_at).toBeNull();
  await person.text("Hi");
  expect((await agentRow(person)).linked_at).not.toBeNull();
  expect(await jobsOf(person)).toEqual([]);
});

it("follows the owner to a new conversation, once linked", async () => {
  const person = await maya();
  const { owner_instance_id: first } = await agentRow(person);
  await deliver(person, {
    inbound_number: person.phone,
    sent_instance_id: "i2",
  });
  expect((await agentRow(person)).owner_instance_id).toBe(first);

  await person.text("Hi");
  await deliver(person, {
    inbound_number: person.phone,
    sent_instance_id: "i2",
  });
  expect((await agentRow(person)).owner_instance_id).toBe("i2");
});

it("queues a stop for anyone else, but never for the owner's conversation", async () => {
  const person = await maya();
  const { owner_instance_id } = await agentRow(person);
  await deliver(person, { sent_instance_id: "i9" });
  await deliver(person, { sent_instance_id: owner_instance_id });
  await deliver(person, { sent_instance_id: null });
  expect((await jobsOf(person)).map((j) => j.payload.instanceId)).toEqual([
    "i9",
  ]);
});

it("handles a repeated delivery once", async () => {
  const person = await maya();
  world.stub.faults.repeatWebhooks = true;
  await person.text("Hi");
  const id = randomUUID();
  const both = [
    deliver(person, { sent_instance_id: "i3" }, { id }),
    deliver(person, { sent_instance_id: "i4" }, { id }),
  ];
  expect(await Promise.all(both)).toEqual([204, 204]);
  expect(await jobsOf(person)).toHaveLength(1);
});

it("rejects a bad signature, an unknown address and another agent's secret", async () => {
  const [person, other] = [await maya(), await maya()];
  const wrong = `whsec_${Buffer.alloc(32, 1).toString("base64")}`;
  expect(await deliver(person, {}, { secret: wrong })).toBe(401);
  expect(await deliver(person, {}, { to: randomUUID() })).toBe(401);
  expect(await deliver(person, {}, { to: "not-an-id" })).toBe(401);
  expect(await deliver(person, {}, { to: other.connectionId })).toBe(401);
});

it("ignores a signed event about another agent or account", async () => {
  const [person, other] = [await maya(), await maya()];
  await deliver(person, { sent_agent_id: other.sentAgentId });
  await deliver(person, { account_id: randomUUID() });
  expect(await jobsOf(person)).toEqual([]);
  expect(await jobsOf(other)).toEqual([]);
});

it("stores no message text or phone number with the event", async () => {
  const person = await maya();
  await person.text("My password is hunter2");
  const { rows } = await world.database.admin.query(
    "select * from webhook_events where agent_id = $1",
    [person.connectionId],
  );
  expect(rows.length).toBeGreaterThan(0);
  expect(JSON.stringify(rows)).not.toContain("hunter2");
  expect(JSON.stringify(rows)).not.toContain(person.phone);
});

/** The owner's conversation ended. */
const ended = (person: Person, outcome: string, more: object = {}) => ({
  agent_id: person.sentAgentId,
  data: { kind: "ended", outcome },
  ...more,
});

async function consentsOf(person: Person) {
  const { rows } = await world.database.admin.query<{
    version: string;
    revoked_at: Date | null;
  }>(
    `select version, revoked_at from consents
     where tenant_id = $1 order by granted_at`,
    [person.tenantId],
  );
  return rows;
}

const consent = (person: Person) =>
  world.database.admin.query(
    `insert into consents (tenant_id, channel, version, granted_at)
     values ($1, 'sms', 'v1', $2)`,
    [person.tenantId, world.now],
  );

const instancesOf = (person: Person) =>
  world.stub.instances(person.sentAgentId);

it("opens a new conversation when Sent ends the owner's", async () => {
  const person = await maya();
  await person.text("Hi");
  const { owner_instance_id: first } = await agentRow(person);
  world.stub.endConversation(person.sentAgentId, first, "failed");
  await world.settle();
  // One that ends right after it starts waits, so this can't go round in circles.
  expect((await agentRow(person)).owner_instance_id).toBe(first);

  world.pass(10 * 60_000);
  await world.settle();
  const { owner_instance_id: second } = await agentRow(person);
  expect(instancesOf(person).map((i) => [i.id, i.state])).toEqual([
    [first, "ended"],
    [second, "waiting"],
  ]);
  expect(await person.text("Still there?")).toEqual(["ok"]);
});

it("doesn't take the end of the owner's older conversation for a stranger's", async () => {
  const person = await maya();
  await person.text("Hi");
  const [own] = instancesOf(person);
  await deliver(
    person,
    ended(person, "expired", {
      sent_instance_id: "older",
      contact_id: own!.contactId,
    }),
    { event: "agent.activity" },
  );
  expect((await person.call("reminder_list")).isError).toBe(false);
  expect(await jobsOf(person)).toEqual([]);

  await deliver(
    person,
    ended(person, "expired", { sent_instance_id: "theirs", contact_id: "c9" }),
    { event: "agent.activity" },
  );
  expect((await person.call("reminder_list")).isError).toBe(true);
});

it("records an opt-out, and texts again only after an opt-in", async () => {
  const person = await maya();
  await consent(person);
  await person.text("Hi");
  world.pass(1_000);
  await person.text(" stop\n");
  world.pass(60 * 60_000);
  await world.settle();
  expect(await consentsOf(person)).toMatchObject([
    { version: "v1", revoked_at: expect.any(Date) },
  ]);
  expect(instancesOf(person).map((i) => i.state)).toEqual(["ended"]);

  await person.text("START");
  expect(await consentsOf(person)).toMatchObject([
    { version: "v1", revoked_at: expect.any(Date) },
    { version: "keyword", revoked_at: null },
  ]);
  expect(instancesOf(person).map((i) => i.state)).toEqual(["ended", "waiting"]);
  expect(await person.text("Hi again")).toEqual(["ok"]);
});

it("sorts opt-outs and opt-ins by when they happened, not when they arrive", async () => {
  const [left, back] = [await maya(), await maya()];
  const at = (minutes: number) =>
    new Date(world.now.getTime() + minutes * 60_000);
  const say = (person: Person, text: string, minutes: number) =>
    deliver(
      person,
      { inbound_number: person.phone, text },
      { at: at(minutes) },
    );
  await consent(left);
  await say(left, "STOP", 2);
  await say(left, "START", 1);
  expect((await consentsOf(left)).map((c) => c.revoked_at !== null)).toEqual([
    true,
  ]);

  await consent(back);
  await say(back, "START", 2);
  await say(back, "STOP", 1);
  expect((await consentsOf(back)).map((c) => c.revoked_at !== null)).toEqual([
    true,
    false,
  ]);
});

it("doesn't take a sentence for an opt-out", async () => {
  const person = await maya();
  await consent(person);
  world.pass(1_000);
  expect(await person.text("Stop reminding me about Ana")).toEqual(["ok"]);
  expect(await consentsOf(person)).toMatchObject([{ revoked_at: null }]);
});
