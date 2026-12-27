import "server-only";
/**
 * Set up one user's agent on Sent, in the order the architecture plan gives.
 *
 * Every result is saved before the next step, so starting again with the same key carries on
 * from where it stopped. Before anything is created we look for one that an unclear earlier try
 * left behind. Nothing goes live until Sent itself reports the spend cap we asked for.
 *
 * Local runs, tests and scripts/phase2 use it. Run one at a time for each key.
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { App } from "@/lib/app";
import { renderContext } from "@/lib/context";
import {
  agents,
  provisions,
  tenants,
  users,
  workspaces,
} from "@/lib/db/schema";
import { createMcpToken, hashMcpToken } from "@/lib/mcp/auth";
import { connectionById } from "@/lib/mcp/connections";
import { SentApiError } from "@/lib/sent/errors";
import {
  mcpServerSchema,
  type Agent,
  type Channels,
  type McpServer,
} from "@/lib/sent/schemas";
import type { WriteOptions } from "@/lib/sent/transport";
import type { CreateAgentRequest } from "@/lib/sent/types";
import { webhookSecretFor } from "@/lib/webhooks/agent-events";

/** Sent's own default is $1,000 a month. */
export const SPEND_CAP = {
  overall_spend_cap_usd: 10,
  overall_spend_cap_period: "monthly",
} as const;

export interface NewUser {
  name: string;
  phone: string;
  timeZone?: string;
  /** Join this workspace. Left out, the user gets a new one. */
  workspaceId?: string;
}

export interface NewAgent {
  definition: CreateAgentRequest;
  /** Where Sent reaches our app. It can't change halfway through. */
  appUrl: string;
  accountId: string;
}

export interface ConnectedAgent {
  tenantId: string;
  userId: string;
  workspaceId: string;
  connectionId: string;
  sentAgentId: string;
  /** Only the caller sees this. We keep its hash and Sent keeps the token. */
  token: string;
}

type Provision = typeof provisions.$inferSelect;

/** Register the user and set up their agent in one go. */
export async function connectAgent(
  app: App,
  user: NewUser,
  agent: NewAgent,
  key: string = randomUUID(),
): Promise<ConnectedAgent> {
  await registerUser(app, user, key);
  return provisionAgent(app, key, agent);
}

/**
 * Save the user, with no call to Sent, so their Google account can be connected before the
 * agent goes live. Doing it again with the same key and phone changes nothing.
 */
export async function registerUser(
  app: App,
  user: NewUser,
  key: string,
): Promise<{ tenantId: string }> {
  const { name, phone, timeZone = "America/New_York" } = user;
  return app.db.system(async (tx) => {
    const [saved] = await tx
      .select({ tenantId: provisions.tenantId, phone: users.phone })
      .from(provisions)
      .innerJoin(tenants, eq(tenants.id, provisions.tenantId))
      .innerJoin(users, eq(users.id, tenants.userId))
      .where(eq(provisions.key, key));
    if (saved) {
      if (saved.phone !== phone)
        throw new Error(`${key} belongs to a user with another phone.`);
      return { tenantId: saved.tenantId };
    }
    // One person can be in several workspaces, so they may already exist.
    const [person] = await tx
      .insert(users)
      .values({ name, phone, timeZone })
      .onConflictDoUpdate({ target: users.phone, set: { name } })
      .returning();
    const workspaceId =
      user.workspaceId ??
      (
        await tx
          .insert(workspaces)
          .values({ name: `${name}'s workspace` })
          .returning()
      )[0]!.id;
    const [tenant] = await tx
      .insert(tenants)
      .values({ userId: person!.id, workspaceId })
      .returning();
    await tx.insert(provisions).values({ key, tenantId: tenant!.id });
    return { tenantId: tenant!.id };
  });
}

export async function findProvision(
  app: App,
  key: string,
): Promise<Provision | undefined> {
  const [row] = await app.db.system((tx) =>
    tx.select().from(provisions).where(eq(provisions.key, key)),
  );
  return row;
}

/** Carries out the steps that are still missing. */
export async function provisionAgent(
  app: App,
  key: string,
  agent: NewAgent,
): Promise<ConnectedAgent> {
  const row = await findProvision(app, key);
  if (!row) throw new Error(`Nobody is registered as ${key}.`);
  if (row.finishedAt) throw new Error(`${key} is already set up.`);
  return new Provisioner(app, agent, row).run();
}

class Provisioner {
  readonly #app: App;
  readonly #agent: NewAgent;
  #row: Provision;

  constructor(app: App, agent: NewAgent, row: Provision) {
    this.#app = app;
    this.#agent = agent;
    this.#row = row;
  }

  async run(): Promise<ConnectedAgent> {
    const { connectionId, tenantId } = this.#row;
    const sentAgentId = await this.#createAgent();
    // At once, so a draft we leave behind can't be deployed by hand with Sent's default.
    await this.#setCap(sentAgentId);
    await this.#createWebhook(sentAgentId);
    const token = await this.#saveConnection(sentAgentId);
    await this.#connectTools(sentAgentId, token);
    await this.#deploy(sentAgentId);
    await this.#openOwnerConversation(sentAgentId);
    const connection = (await connectionById(this.#app.db, connectionId))!;
    const { userId, workspaceId } = connection;
    return {
      ...{ tenantId, userId, workspaceId },
      ...{ connectionId, sentAgentId, token },
    };
  }

  // Steps ----------------------------------------------------------------

  async #createAgent(): Promise<string> {
    const { sent } = this.#app;
    const { definition } = this.#agent;
    if (this.#row.sentAgentId) return this.#row.sentAgentId;
    // The suffix tells this agent apart from every other one on the shared profile.
    const name = `${definition.name} ${this.#row.connectionId.slice(0, 8)}`;
    const { items } = await sent.agents.list();
    const found = items.filter((a) => a.name === name);
    if (found.length > 1) throw new Error(`Several agents are named ${name}.`);
    const [left] = found;
    if (left) {
      if (left.status !== "draft")
        throw new Error(`${name} is ${left.status}, but we never deployed it.`);
      await this.#save({ sentAgentId: left.id }, "agent");
      return left.id;
    }
    const created = await this.#write(
      "agent",
      (write) => sent.agents.create({ ...definition, name }, write),
      ({ id }) => ({ sentAgentId: id }),
    );
    return created.id;
  }

  async #setCap(agentId: string): Promise<void> {
    const { agents: api } = this.#app.sent;
    if (!(await this.#hasCap(agentId)))
      await this.#write("cap", (write) =>
        api.updateGuardrails(agentId, SPEND_CAP, write),
      );
  }

  /** What Sent reports, not what it answered when we set it. */
  async #hasCap(agentId: string): Promise<boolean> {
    const seen = await this.#app.sent.agents.getGuardrails(agentId);
    return (
      seen.overall_spend_cap_usd === SPEND_CAP.overall_spend_cap_usd &&
      seen.overall_spend_cap_period === SPEND_CAP.overall_spend_cap_period
    );
  }

  async #createWebhook(agentId: string): Promise<void> {
    const { sent, vault } = this.#app;
    const { connectionId, webhookId, webhookSecret } = this.#row;
    const display_name = `Instinct ${connectionId}`;
    const endpoint_url = `${this.#agent.appUrl}/api/webhooks/sent/${connectionId}`;
    const ours = (await this.#webhooks()).filter(
      (w) => w.display_name === display_name,
    );
    if (webhookId && webhookSecret) {
      const [only, ...others] = ours;
      if (only?.id === webhookId && others.length === 0) {
        if (only.endpoint_url === endpoint_url) return;
        throw new Error(
          `The webhook goes to ${only.endpoint_url}. Use the same app address as before.`,
        );
      }
    }
    // The secret is shown once. A webhook whose secret we lost is no use, so replace it.
    await this.#save({ webhookId: null, webhookSecret: null }, "webhook");
    for (const { id } of ours) await sent.webhooks.delete(id);
    await this.#write(
      "webhook",
      (write) =>
        sent.webhooks.create(
          {
            ...{ display_name, endpoint_url, agent_id: agentId },
            event_types: ["agent", "message"],
          },
          write,
        ),
      ({ id, signing_secret }) => {
        if (!signing_secret)
          throw new Error("The webhook came with no secret.");
        return {
          webhookId: id,
          webhookSecret: vault.encrypt(
            signing_secret,
            webhookSecretFor(connectionId),
          ),
        };
      },
    );
  }

  async #webhooks() {
    const found = [];
    for (let page = 1; ; page++) {
      const { webhooks, pagination } = await this.#app.sent.webhooks.list({
        ...{ page, page_size: 100 },
      });
      found.push(...webhooks);
      if (!pagination?.has_more) return found;
    }
  }

  /** The row our two routes look up. It has to exist before Sent first calls them. */
  async #saveConnection(sentAgentId: string): Promise<string> {
    const { vault, db } = this.#app;
    const { connectionId, tenantId, webhookSecret, mcpToken } = this.#row;
    const boundTo = `provision-token:${connectionId}`;
    const token = mcpToken
      ? vault.decrypt(mcpToken, boundTo)
      : createMcpToken().token;
    if (!mcpToken)
      await this.#save({ mcpToken: vault.encrypt(token, boundTo) });
    const row = {
      sentAccountId: this.#agent.accountId,
      ...{ sentAgentId, tokenHash: hashMcpToken(token) },
      webhookSecret: webhookSecret!,
    };
    await db.system((tx) =>
      tx
        .insert(agents)
        .values({ id: connectionId, tenantId, ...row })
        .onConflictDoUpdate({ target: agents.id, set: row }),
    );
    return token;
  }

  async #connectTools(agentId: string, token: string): Promise<void> {
    const { mcpServers } = this.#app.sent;
    const url = `${this.#agent.appUrl}/api/mcp`;
    const listed = mcpServersIn(await mcpServers.list(agentId));
    if (listed.length > 1 || listed.some((s) => s.url !== url))
      throw new Error(
        "The agent has an MCP server we don't expect. Use the same app address as before.",
      );
    const [left] = listed;
    // The answer to a refresh also tells us the tools and whether Sent can reach them.
    const server = left
      ? await this.#write("refresh", (write) =>
          mcpServers.refresh(agentId, left.id, write),
        )
      : await this.#write(
          "mcp",
          (write) =>
            mcpServers.register(
              agentId,
              { name: "instinct", url, api_key: token },
              write,
            ),
          ({ id }) => ({ mcpServerId: id }),
        );
    if (left) await this.#save({ mcpServerId: left.id }, "mcp");
    if (server.status !== "connected")
      throw new Error(`The MCP server is ${server.status}.`);
    const tools = [...this.#app.tools.keys()].sort();
    const offered = (server.tools ?? []).map((t) => t.name).sort();
    if (!sameList(offered, tools))
      throw new Error("Sent found other tools than the ones this app offers.");
    await this.#write("grant", (write) =>
      mcpServers.setGrant(agentId, server.id, { tools }, write),
    );
  }

  /** From here on the agent can reach a real person, so read everything back first. */
  async #deploy(agentId: string): Promise<void> {
    const { agents: api } = this.#app.sent;
    if (!(await this.#hasCap(agentId)))
      throw new Error(
        `Sent doesn't report a cap of $${SPEND_CAP.overall_spend_cap_usd} ${SPEND_CAP.overall_spend_cap_period}. Not deploying.`,
      );
    const agent = await api.get(agentId);
    await this.#checkDraft(agent);
    // An earlier try may have gone through without us hearing of it.
    if (agent.status !== "live") {
      if (agent.status !== "draft")
        throw new Error(`The agent is ${agent.status}. Not deploying.`);
      const { ready, errors, account_items } = await api.getReadiness(agentId);
      if (!ready)
        throw new Error(
          `The agent isn't ready: ${JSON.stringify([errors, account_items])}`,
        );
      await this.#write("deploy", (write) =>
        api.deploy(agentId, { label: "v1" }, write),
      );
    }
    await this.#save({ deployedAt: this.#app.now() });
  }

  /** Sent must hold the draft we meant. A default it filled in could buy numbers. */
  async #checkDraft(agent: Agent): Promise<void> {
    const { basics, channels } = this.#agent.definition;
    const wrong = [
      ...(["mode", "decisions"] as const).filter(
        (f) => basics?.[f] && agent.basics?.[f] !== basics[f],
      ),
      ...(["numbers_on_demand", "templates_on_demand"] as const).filter(
        (f) =>
          channels?.[f] !== undefined && agent.channels?.[f] !== channels[f],
      ),
      ...(channels?.sender_ids &&
      !sendsOnlyFrom(
        channels.sender_ids,
        agent.channels?.sender_ids ?? [],
        await this.#app.sent.channels.list(),
      )
        ? ["sender_ids"]
        : []),
    ];
    const [server, ...others] = agent.connected_mcp_servers ?? [];
    if (
      others.length > 0 ||
      server?.server_id !== this.#row.mcpServerId ||
      !sameList([...(server?.tools ?? [])].sort(), [
        ...[...this.#app.tools.keys()].sort(),
      ])
    )
      wrong.push("connected_mcp_servers");
    if (wrong.length > 0)
      throw new Error(
        `The draft on Sent has the wrong ${wrong.join(", ")}. Not deploying.`,
      );
  }

  /** Sent returns the conversation that is already open, so repeating this is safe. */
  async #openOwnerConversation(agentId: string): Promise<void> {
    const { db, sent, now } = this.#app;
    const { connectionId, key } = this.#row;
    const connection = (await connectionById(db, connectionId))!;
    const [user] = await db.system((tx) =>
      tx
        .select({ phone: users.phone })
        .from(users)
        .where(eq(users.id, connection.userId)),
    );
    const context = await renderContext(this.#app, connection);
    const { created, existing } = await this.#write("owner", (write) =>
      sent.instances.create(
        agentId,
        { instances: [{ phone_number: user!.phone, context }] },
        write,
      ),
    );
    const [owner] = [...created, ...existing];
    if (!owner?.contact_id) throw new Error("Sent named no owner contact.");
    await db.system(async (tx) => {
      await tx
        .update(agents)
        .set({
          ownerContactId: owner.contact_id,
          ownerInstanceId: owner.instance_id,
        })
        .where(eq(agents.id, connectionId));
      await tx
        .update(provisions)
        .set({ finishedAt: now(), webhookSecret: null, mcpToken: null })
        .where(eq(provisions.key, key));
    });
  }

  // Saving ---------------------------------------------------------------

  /**
   * Save an idempotency key, then send. The key is dropped with the result, or when Sent
   * clearly refused. After anything unclear it stays, so the next try repeats this one.
   */
  async #write<T>(
    step: string,
    send: (options: WriteOptions) => Promise<T>,
    result: (answer: T) => Partial<Provision> = () => ({}),
  ): Promise<T> {
    let idempotencyKey = this.#row.writeKeys[step];
    if (!idempotencyKey) {
      idempotencyKey = `${step}-${randomUUID()}`;
      await this.#save({
        writeKeys: { ...this.#row.writeKeys, [step]: idempotencyKey },
      });
    }
    let answer: T;
    try {
      answer = await send({ idempotencyKey });
    } catch (error) {
      if (error instanceof SentApiError && !error.outcomeUnknown)
        await this.#save({}, step);
      throw error;
    }
    await this.#save(result(answer), step);
    return answer;
  }

  async #save(change: Partial<Provision>, finished?: string): Promise<void> {
    const set = { ...change };
    if (finished) {
      set.writeKeys = { ...this.#row.writeKeys };
      delete set.writeKeys[finished];
    }
    if (Object.keys(set).length === 0) return;
    const [row] = await this.#app.db.system((tx) =>
      tx
        .update(provisions)
        .set(set)
        .where(eq(provisions.key, this.#row.key))
        .returning(),
    );
    this.#row = row!;
  }
}

const smsNumbers = (channels: Channels) =>
  (channels.sms ?? []).flatMap((market) => market.numbers ?? []);

/**
 * Sent turns each number into several sender IDs, and lists only the SMS one with its number.
 * So ours must all be there, and none may belong to another number, such as the protected one.
 */
function sendsOnlyFrom(
  numbers: string[],
  senderIds: string[],
  channels: Channels,
): boolean {
  const known = smsNumbers(channels);
  const ids = numbers.map(
    (n) => known.find((k) => k.sender_value === n)?.sender_id,
  );
  const others = [
    ...known.filter((k) => !ids.includes(k.sender_id)),
    ...(channels.voice ?? []).filter((v) => !numbers.includes(v.number)),
  ];
  return (
    ids.every((id) => id && senderIds.includes(id)) &&
    !others.some((k) => k.sender_id && senderIds.includes(k.sender_id))
  );
}

const sameList = (a: string[], b: string[]) =>
  JSON.stringify(a) === JSON.stringify(b);

/** Nobody has seen this response yet, so accept a bare list or `items` and nothing else. */
function mcpServersIn(data: unknown): McpServer[] {
  const items = Array.isArray(data)
    ? (data as unknown[])
    : (data as { items?: unknown } | null)?.items;
  const parsed = mcpServerSchema.array().safeParse(items);
  if (!parsed.success)
    throw new Error("Can't read the agent's list of MCP servers.");
  return parsed.data;
}

/** Why an agent can't have this number, or undefined if it is free. */
export function senderProblem(
  number: string,
  seen: {
    channels: Channels;
    agents: {
      id: string;
      channels?: { sender_ids?: string[] | null } | null;
    }[];
    testNumbers: string[];
    /** Our own agent, when carrying on. */
    ownAgentId?: string | null;
  },
): string | undefined {
  if (seen.testNumbers.includes(number))
    return "It is one of PHASE0_SENDER_NUMBERS, which the tests use.";
  const found = smsNumbers(seen.channels).find(
    (n) => n.sender_value === number,
  );
  if (!found) return "It isn't an SMS number on this Sender Profile.";
  if (found.status !== "ACTIVE") return `It is ${found.status}, not ACTIVE.`;
  // Without its ID we couldn't see an agent using it.
  if (!found.sender_id) return "Sent gives no ID for it.";
  const user = seen.agents.find(
    (a) =>
      a.id !== seen.ownAgentId &&
      a.channels?.sender_ids?.some(
        (s) => s === number || s === found.sender_id,
      ),
  );
  return user && `Agent ${user.id} already uses it.`;
}
