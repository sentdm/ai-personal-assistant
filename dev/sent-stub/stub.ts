/**
 * A stand-in for Sent Agents that runs on this machine and can't reach a real person.
 *
 * It mirrors observed Sent Agents behavior locally. Passing
 * against it shows our code is right, not that Sent behaves this way. Where Sent's behavior is
 * unknown, there is an option, and tests use the worse case.
 */
import { createHmac, randomBytes, randomUUID } from "node:crypto";

/** Phase 0 saw calls dropped 19.7 seconds after they arrived. */
const TOOL_TIMEOUT_MS = 19_700;
/** What Sent tells the agent when a tool call gets no answer. */
export const NO_ANSWER =
  "The call was sent, but no answer came back: it may have run. Check before calling it again.";

type Json = Record<string, unknown>;

export interface StubTool {
  name: string;
  description: string;
  inputSchema: Json;
  annotations?: { readOnlyHint?: boolean };
}

export interface ToolAnswer {
  text: string;
  isError: boolean;
}

export interface Turn {
  cause: "message_received" | "context_updated";
  goal: string;
  skills: { name: string; description?: string; markdown: string }[];
  context: Json;
  history: readonly { from: "contact" | "agent"; text: string }[];
  tools: readonly StubTool[];
  call(name: string, args?: Json): Promise<ToolAnswer>;
  say(text: string): Promise<void>;
}

/** Plays the agent's model for one turn. Not texting back is a valid choice. */
export type Brain = (turn: Turn) => Promise<void>;

interface Instance {
  id: string;
  contactId: string;
  state: "pending" | "waiting" | "active" | "ended";
  openedBy: "contact" | null;
  context: Json;
  createdAt: Date;
  endedAt: Date | null;
  history: { from: "contact" | "agent"; text: string }[];
  events: Json[];
}

interface McpServer {
  id: string;
  name: string;
  url: string;
  token: string;
  status: string;
  tools: StubTool[];
  granted: string[];
}

interface Agent {
  id: string;
  number: string;
  definition: Json;
  status: "draft" | "live" | "stopped";
  changed: boolean;
  version: number;
  capUsd: number;
  capPeriod: string;
  mcp?: McpServer;
  webhook?: { id: string; name: string; url: string; secret: string };
  instances: Instance[];
}

export interface SentText {
  agentId: string;
  to: string;
  text: string;
}

export interface StubOptions {
  /** Reaches the app. Tests route it straight to the handlers. */
  fetch: typeof fetch;
  brain: Brain;
  now?: () => Date;
  toolTimeoutMs?: number;
}

export interface Faults {
  /** How GET …/instances misbehaves. `stale` leaves out the instances in `hidden`. */
  list?: "error" | "hang" | "malformed" | "stale";
  /** If set, `list` fault applies only when `?state=` matches this value. */
  listState?: "pending" | "active" | "waiting" | "ended";
  hidden: Set<string>;
  /** Drop this many tool answers after the server has done the work. */
  dropAnswers: number;
  /** Deliver every webhook twice, with the same ID. */
  repeatWebhooks: boolean;
  /** Refuse to end an instance this many times. */
  failStops: number;
  /** Accept a wake but never run the turn. */
  missWakes: number;
  /**
   * Whether a turn goes on after its instance is stopped. Phase 0 didn't settle this, so the
   * worse case is the default.
   */
  turnsSurviveStop: boolean;
  /** Answer a change to the spend cap as if it worked, and keep the old one. */
  ignoreCap: boolean;
}

export function noFaults(): Faults {
  return {
    list: undefined,
    listState: undefined,
    hidden: new Set(),
    dropAnswers: 0,
    repeatWebhooks: false,
    failStops: 0,
    missWakes: 0,
    turnsSurviveStop: true,
    ignoreCap: false,
  };
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export class SentStub {
  readonly accountId = randomUUID();
  readonly apiKey = `stub_${randomBytes(16).toString("hex")}`;
  /** Every text an agent sent. */
  readonly outbox: SentText[] = [];
  /** Every GET …/instances query observed, for asserting state-filtered owner checks. */
  readonly listQueries: { agentId: string; state: string | null }[] = [];
  readonly faults = noFaults();
  /** The profile's own numbers. */
  readonly numbers = ["+12125550100", "+12125550188"].map((number) => ({
    ...{ number, sms: randomUUID(), other: randomUUID() },
  }));
  brain: Brain;
  onText?: (text: SentText) => void;

  readonly #options: StubOptions;
  readonly #agents = new Map<string, Agent>();
  /** Contacts belong to the profile, so one phone has one contact ID for every agent. */
  readonly #contacts = new Map<string, string>();
  readonly #replays = new Map<string, Response>();
  readonly #running = new Set<Promise<unknown>>();
  #sequence = 0;

  constructor(options: StubOptions) {
    this.#options = options;
    this.brain = options.brain;
  }

  // What tests and the chat use ------------------------------------------

  contactId(phone: string): string {
    let id = this.#contacts.get(phone);
    if (!id) this.#contacts.set(phone, (id = randomUUID()));
    return id;
  }

  /** Every agent, with what is attached to it. */
  get agents(): readonly Readonly<Agent>[] {
    return [...this.#agents.values()];
  }

  /** Sent keeps answers for 24 hours. After that the same key does the work again. */
  forgetAnswers(): void {
    this.#replays.clear();
  }

  instances(agentId: string): readonly Readonly<Instance>[] {
    return this.#agent(agentId).instances;
  }

  /** Someone texts the agent's number. */
  async receiveText(
    agentId: string,
    from: string,
    text: string,
  ): Promise<void> {
    const agent = this.#agent(agentId);
    const contactId = this.contactId(from);
    const theirs = agent.instances.filter((i) => i.contactId === contactId);
    let instance = theirs.find((i) => i.state !== "ended");
    const ended = instance ? undefined : theirs.at(-1);
    if (!instance && !ended && agent.status === "live")
      instance = this.#openInstance(agent, contactId, {});
    if (instance) instance.openedBy ??= "contact";

    this.#emit(agent, "message", "message.received", {
      message_id: randomUUID(),
      inbound_number: from,
      outbound_number: agent.number,
      text,
      channel: "sms",
      sent_agent_id: agent.id,
      // A stopped contact's texts still arrive, tagged with the instance that ended.
      sent_instance_id: (instance ?? ended)?.id ?? null,
    });
    if (!instance) return;
    instance.history.push({ from: "contact", text });
    this.#track(this.#runTurn(agent, instance, "message_received"));
  }

  /** Resolves once every turn and webhook has finished. */
  async idle(): Promise<void> {
    while (this.#running.size > 0) await Promise.all(this.#running);
  }

  // The API --------------------------------------------------------------

  async handle(request: Request): Promise<Response> {
    try {
      if (request.headers.get("x-api-key") !== this.apiKey)
        throw new HttpError(401, "AUTH_002", "Invalid or missing API key");
      const key = request.headers.get("idempotency-key");
      const url = new URL(request.url);
      const replayKey = key && `${request.method} ${url.pathname} ${key}`;
      const replay = replayKey ? this.#replays.get(replayKey) : undefined;
      if (replay) return replay.clone();

      const text = await request.text();
      const response = await this.#route(
        request.method,
        url,
        text ? (JSON.parse(text) as Json) : {},
      );
      if (replayKey) this.#replays.set(replayKey, response.clone());
      return response;
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      return Response.json(
        {
          success: false,
          data: null,
          error: { code: error.code, message: error.message },
        },
        { status: error.status },
      );
    }
  }

  async #route(method: string, url: URL, body: Json): Promise<Response> {
    const ok = (data: unknown, status = 200) =>
      Response.json({ success: true, data, error: null }, { status });
    const [, version, resource, agentId, section, itemId, tail] =
      url.pathname.split("/");
    const route = [
      method,
      resource,
      agentId && ":agent",
      section,
      itemId && ":item",
      tail,
    ]
      .filter(Boolean)
      .join(" ");
    if (version !== "v3") throw new HttpError(404, "NOT_FOUND", "Not found");

    switch (route) {
      case "POST agents":
        return ok(this.#createAgent(body), 201);
      case "GET agents":
        // Here the version is a plain number.
        return ok({
          items: this.agents.map((a) => ({
            ...this.#describe(a),
            version: a.version || null,
          })),
        });
      case "GET agents :agent":
        // Otherwise it reads one agent, below.
        if (agentId === "prerequisites")
          return ok({ ready: true, account_items: [] });
        break;
      case "GET channels":
        return ok({
          customer_id: this.accountId,
          sms: [
            {
              numbers: this.numbers.map(({ number, sms }) => ({
                ...{ sender_id: sms, sender_value: number, status: "ACTIVE" },
              })),
            },
          ],
        });
      case "POST webhooks":
        return ok(this.#createWebhook(body), 201);
      case "GET webhooks": {
        const all = this.agents.flatMap((a) =>
          a.webhook ? [describeWebhook(a.id, a.webhook)] : [],
        );
        const size = Number(url.searchParams.get("page_size") ?? 20);
        const start = (Number(url.searchParams.get("page") ?? 1) - 1) * size;
        return ok({
          webhooks: all.slice(start, start + size),
          pagination: { has_more: start + size < all.length },
        });
      }
      case "DELETE webhooks :agent": {
        const owner = this.agents.find((a) => a.webhook?.id === agentId);
        if (!owner) throw new HttpError(404, "RESOURCE_001", "No such webhook");
        this.#agents.get(owner.id)!.webhook = undefined;
        return new Response(null, { status: 204 });
      }
    }
    const agent = this.#agent(agentId ?? "");
    const instance = () => {
      const found = agent.instances.find((i) => i.id === itemId);
      if (!found) throw new HttpError(404, "RESOURCE_001", "No such instance");
      return found;
    };

    switch (route) {
      case "GET agents :agent":
        return ok(this.#describe(agent));
      case "PATCH agents :agent draft":
        Object.assign(agent.definition, body);
        agent.changed = true;
        return ok(this.#describe(agent));
      case "PATCH agents :agent guardrails":
        if (!this.faults.ignoreCap) {
          agent.capUsd = Number(body.overall_spend_cap_usd ?? agent.capUsd);
          agent.capPeriod = String(
            body.overall_spend_cap_period ?? agent.capPeriod,
          );
        }
        return ok({ ...body });
      case "GET agents :agent guardrails":
        return ok({
          overall_spend_cap_usd: agent.capUsd,
          overall_spend_cap_period: agent.capPeriod,
        });
      case "GET agents :agent readiness":
        return ok({ ready: true, errors: [], warnings: [], account_items: [] });
      case "POST agents :agent deploy":
        if (!agent.changed)
          throw new HttpError(
            409,
            "CONFLICT_025",
            "Nothing to deploy: the draft is the version that runs.",
          );
        agent.changed = false;
        agent.status = "live";
        agent.version += 1;
        return ok(this.#describe(agent));
      case "POST agents :agent mcp-servers":
        return ok(await this.#registerServer(agent, body), 201);
      // Phase 0 never read this list, so its shape is a guess.
      case "GET agents :agent mcp-servers":
        return ok({ items: agent.mcp ? [describeServer(agent.mcp)] : [] });
      case "POST agents :agent mcp-servers :item refresh": {
        if (agent.mcp?.id !== itemId)
          throw new HttpError(404, "RESOURCE_001", "No such server");
        await this.#readTools(agent.mcp!);
        return ok(describeServer(agent.mcp!));
      }
      case "PUT agents :agent mcp-servers :item grant":
        agent.mcp!.granted = body.tools as string[];
        agent.changed = true;
        return ok({ id: agent.id, version: null, spec: null });
      case "GET agents :agent instances":
        return this.#listInstances(agent, url, ok);
      case "POST agents :agent instances":
        return ok(this.#createInstances(agent, body));
      case "GET agents :agent instances :item":
        return ok(this.#describeInstance(agent, instance(), true));
      case "GET agents :agent instances :item events": {
        const { items, next_cursor } = page(instance().events, url, 500);
        // L4 confirmed Sent returns an integer cursor matching the last event's id.
        return ok({ items, next_cursor: next_cursor && Number(next_cursor) });
      }
      case "PATCH agents :agent instances :item": {
        const target = instance();
        // L3 confirmed PATCH on an ended instance returns 200, updates context, and skips wake.
        target.context = (body.context as Json) ?? target.context;
        if (target.state !== "ended" && body.wake === true) {
          if (this.faults.missWakes > 0) this.faults.missWakes -= 1;
          else this.#track(this.#runTurn(agent, target, "context_updated"));
        }
        return ok(this.#describeInstance(agent, target, true));
      }
      case "DELETE agents :agent instances :item": {
        const target = instance();
        if (this.faults.failStops > 0) {
          this.faults.failStops -= 1;
          throw new HttpError(503, "SERVICE_001", "Try again");
        }
        if (target.state !== "ended") {
          target.state = "ended";
          target.endedAt = this.#now();
          this.#activity(agent, target, {
            kind: "ended",
            reason: "customer",
            outcome: "stopped",
          });
        }
        return new Response(null, { status: 204 });
      }
      default:
        throw new HttpError(404, "NOT_FOUND", `The stub has no ${route}`);
    }
  }

  #now(): Date {
    return this.#options.now?.() ?? new Date();
  }

  #agent(id: string): Agent {
    const agent = this.#agents.get(id);
    if (!agent) throw new HttpError(404, "RESOURCE_001", "No such agent");
    return agent;
  }

  #describe(agent: Agent): Json {
    return {
      id: agent.id,
      profile_id: this.accountId,
      name: agent.definition.name,
      status: agent.status,
      version: agent.version ? { number: agent.version, label: null } : null,
      draft: { has_changes: agent.changed },
      basics: agent.definition.basics,
      channels: this.#channelsOf(agent),
      connected_mcp_servers: agent.mcp
        ? [{ server_id: agent.mcp.id, tools: agent.mcp.granted }]
        : [],
    };
  }

  /** One number comes back as two sender IDs, and only the first is in GET /v3/channels. */
  #channelsOf(agent: Agent): Json | undefined {
    const channels = agent.definition.channels as Json | undefined;
    const wanted = (channels?.sender_ids as string[] | undefined) ?? [];
    return (
      channels && {
        ...channels,
        sender_ids: this.numbers
          .filter((n) => wanted.includes(n.number))
          .flatMap(({ sms, other }) => [sms, other]),
      }
    );
  }

  #createAgent(body: Json): Json {
    const senders = (body.channels as { sender_ids?: string[] })?.sender_ids;
    const agent: Agent = {
      id: randomUUID(),
      number: senders?.[0] ?? "+12125550100",
      definition: body,
      status: "draft",
      changed: true,
      version: 0,
      capUsd: 1000,
      capPeriod: "monthly",
      instances: [],
    };
    this.#agents.set(agent.id, agent);
    return this.#describe(agent);
  }

  #createWebhook(body: Json): Json {
    const agent = this.#agent(String(body.agent_id));
    agent.webhook = {
      id: randomUUID(),
      name: String(body.display_name),
      url: String(body.endpoint_url),
      secret: `whsec_${randomBytes(32).toString("base64")}`,
    };
    return {
      ...describeWebhook(agent.id, agent.webhook),
      signing_secret: agent.webhook.secret,
    };
  }

  async #registerServer(agent: Agent, body: Json): Promise<Json> {
    const server = {
      id: randomUUID(),
      name: String(body.name),
      url: String(body.url),
      token: String(body.api_key),
      status: "unreachable",
      tools: [] as StubTool[],
      granted: [] as string[],
    };
    await this.#readTools(server);
    agent.mcp = server;
    return describeServer(server);
  }

  async #readTools(server: McpServer): Promise<void> {
    // Sent tries a newer method first and falls back when the server doesn't know it.
    await this.#rpc(server, "server/discover", {});
    await this.#rpc(server, "initialize", INITIALIZE);
    const listed = await this.#rpc(server, "tools/list", {});
    server.tools = ((listed?.result as Json)?.tools as StubTool[]) ?? [];
    server.status = listed?.result ? "connected" : "unreachable";
  }

  #openInstance(agent: Agent, contactId: string, context: Json): Instance {
    const instance: Instance = {
      id: randomUUID(),
      contactId,
      state: "waiting",
      openedBy: null,
      context,
      createdAt: this.#now(),
      endedAt: null,
      history: [],
      events: [],
    };
    agent.instances.push(instance);
    this.#record(instance, "agent.instance_started", {
      version: agent.version,
    });
    return instance;
  }

  #createInstances(agent: Agent, body: Json): Json {
    const created: Json[] = [];
    const existing: Json[] = [];
    for (const item of body.instances as Json[]) {
      const phone = String(item.phone_number);
      const contactId = this.contactId(phone);
      const open = agent.instances.find(
        (i) => i.contactId === contactId && i.state !== "ended",
      );
      const instance =
        open ??
        this.#openInstance(agent, contactId, (item.context as Json) ?? {});
      (open ? existing : created).push({
        instance_id: instance.id,
        contact_id: contactId,
        phone_number: phone,
      });
    }
    return { created, existing };
  }

  #describeInstance(agent: Agent, instance: Instance, full = false): Json {
    return {
      id: instance.id,
      profile_id: this.accountId,
      agent_id: agent.id,
      contact_id: instance.contactId,
      opened_by: instance.openedBy,
      state: instance.state,
      waiting_on: "contact",
      outcome: instance.state === "ended" ? "stopped" : null,
      created_at: instance.createdAt.toISOString(),
      ended_at: instance.endedAt?.toISOString() ?? null,
      ...(full && { context: instance.context }),
    };
  }

  async #listInstances(
    agent: Agent,
    url: URL,
    ok: (data: unknown) => Response,
  ): Promise<Response> {
    const state = url.searchParams.get("state");
    this.listQueries.push({ agentId: agent.id, state });
    const { list, listState, hidden } = this.faults;
    const fault = !listState || listState === state ? list : undefined;
    if (fault === "error") throw new HttpError(503, "SERVICE_001", "Try again");
    if (fault === "hang") return new Promise(() => {});
    const all = agent.instances.filter(
      (i) =>
        (fault !== "stale" || !hidden.has(i.id)) &&
        (!state || i.state === state),
    );
    const { items: found, next_cursor } = page(all, url, 200);
    const items = found.map((i) => this.#describeInstance(agent, i));
    if (fault === "malformed")
      return ok({ items: items.map((i) => ({ ...i, contact_id: undefined })) });
    return ok({ items, next_cursor });
  }

  // Turns ----------------------------------------------------------------

  async #runTurn(
    agent: Agent,
    instance: Instance,
    cause: Turn["cause"],
  ): Promise<void> {
    const turnId = randomUUID();
    const stopped = () =>
      instance.state === "ended" && !this.faults.turnsSurviveStop;
    let texts = 0;
    if (instance.state !== "ended") instance.state = "active";
    await this.brain({
      cause,
      goal: String((agent.definition.basics as Json)?.goal ?? ""),
      skills: (agent.definition.skills as Turn["skills"]) ?? [],
      context: instance.context,
      history: instance.history,
      tools: (agent.mcp?.tools ?? []).filter((t) =>
        agent.mcp!.granted.includes(t.name),
      ),
      call: async (name, args = {}) => {
        if (stopped()) throw new Error("The turn was cancelled.");
        const answer = await this.#callTool(agent, name, args);
        this.#record(
          instance,
          answer.text === NO_ANSWER ? "agent.tool_failed" : "agent.tool_called",
          { name, turn_id: turnId },
        );
        return answer;
      },
      say: async (text) => {
        if (stopped()) throw new Error("The turn was cancelled.");
        texts += 1;
        instance.history.push({ from: "agent", text });
        const to = [...this.#contacts].find(
          ([, id]) => id === instance.contactId,
        )![0];
        const sent = { agentId: agent.id, to, text };
        this.outbox.push(sent);
        this.onText?.(sent);
        this.#activity(agent, instance, {
          kind: "messaging",
          channel: "sms",
          message_id: randomUUID(),
        });
      },
    });
    if (instance.state === "active") instance.state = "waiting";
    this.#record(instance, "agent.decision_made", {
      wake: cause,
      decision: texts > 0 ? "to_message" : "to_wait",
      turn_id: turnId,
    });
    this.#activity(agent, instance, {
      kind: "waiting",
      waiting_on: "contact",
      turn_id: turnId,
    });
  }

  /** Each call opens a session of its own. Nothing in it says who is texting. */
  async #callTool(agent: Agent, name: string, args: Json): Promise<ToolAnswer> {
    const server = agent.mcp;
    if (!server?.granted.includes(name))
      return { text: `No tool named ${name}.`, isError: true };
    await this.#rpc(server, "initialize", INITIALIZE, 1);
    await this.#rpc(server, "notifications/initialized", undefined);
    const trace = `00-${randomBytes(16).toString("hex")}-${randomBytes(8).toString("hex")}-03`;
    const params = { name, arguments: args, _meta: { traceparent: trace } };
    const reply = await this.#rpc(server, "tools/call", params, 2);
    if (this.faults.dropAnswers > 0) {
      this.faults.dropAnswers -= 1;
      return { text: NO_ANSWER, isError: true };
    }
    if (!reply) return { text: NO_ANSWER, isError: true };
    if (reply.error)
      return { text: String((reply.error as Json).message), isError: true };
    const result = reply.result as {
      content: { text: string }[];
      isError?: boolean;
    };
    return {
      text: result.content.map((c) => c.text).join("\n"),
      isError: result.isError === true,
    };
  }

  /** Undefined means no usable answer came back in time. Sent never retries. */
  async #rpc(
    server: { url: string; token: string },
    method: string,
    params: Json | undefined,
    id = 1,
  ): Promise<Json | undefined> {
    try {
      const response = await this.#options.fetch(server.url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${server.token}`,
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          "mcp-protocol-version": "2025-11-25",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          ...(method.startsWith("notifications/") ? {} : { id }),
          method,
          ...(params && { params }),
        }),
        signal: AbortSignal.timeout(
          this.#options.toolTimeoutMs ?? TOOL_TIMEOUT_MS,
        ),
      });
      const text = await response.text();
      return text ? (JSON.parse(text) as Json) : undefined;
    } catch {
      return undefined;
    }
  }

  // Events ---------------------------------------------------------------

  #record(instance: Instance, type: string, payload: Json): void {
    instance.events.push({
      id: ++this.#sequence,
      event_id: randomUUID(),
      type,
      actor: "system",
      payload,
      occurred_at: this.#now().toISOString(),
    });
  }

  #activity(agent: Agent, instance: Instance, data: Json): void {
    this.#emit(agent, "agent", "agent.activity", {
      agent_id: agent.id,
      instance_id: instance.id,
      contact_id: instance.contactId,
      occurred_at: this.#now().toISOString(),
      data,
    });
  }

  #emit(agent: Agent, field: string, event: string, payload: Json): void {
    if (!agent.webhook) return;
    const body = JSON.stringify({
      field,
      event,
      timestamp: this.#now().toISOString(),
      payload: {
        event_id: randomUUID(),
        account_id: this.accountId,
        ...payload,
      },
    });
    const id = `msg_${randomUUID()}`;
    this.#track(this.#deliver(agent.webhook, id, body));
    if (this.faults.repeatWebhooks)
      this.#track(this.#deliver(agent.webhook, id, body));
  }

  /** Standard Webhooks signature. Anything but a 2xx is retried. */
  async #deliver(
    webhook: { url: string; secret: string },
    id: string,
    body: string,
  ): Promise<void> {
    const key = Buffer.from(webhook.secret.replace(/^whsec_/, ""), "base64");
    for (let attempt = 0; attempt < 5; attempt++) {
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = createHmac("sha256", key)
        .update(`${id}.${timestamp}.${body}`)
        .digest("base64");
      const response = await this.#options
        .fetch(webhook.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "webhook-id": id,
            "webhook-timestamp": timestamp,
            "webhook-signature": `v1,${signature}`,
          },
          body,
        })
        .catch(() => undefined);
      if (response?.ok) return;
      await new Promise((resolve) => setTimeout(resolve, 50 * 2 ** attempt));
    }
  }

  #track(work: Promise<unknown>): void {
    const settled = work
      .catch((error: unknown) => {
        // A cancelled turn is expected. Anything else is a bug in the stub or the brain.
        if (!String(error).includes("cancelled")) console.error("stub:", error);
      })
      .finally(() => this.#running.delete(settled));
    this.#running.add(settled);
  }
}

const describeServer = ({ id, name, url, status, tools }: McpServer): Json => ({
  ...{ id, name, url, status, tools },
});

const describeWebhook = (
  agentId: string,
  { id, name, url }: NonNullable<Agent["webhook"]>,
): Json => ({
  ...{ id, display_name: name, endpoint_url: url },
  ...{ is_active: true, agent_id: agentId },
});

const INITIALIZE: Json = {
  protocolVersion: "2025-11-25",
  capabilities: {},
  clientInfo: { name: "Sent", version: "1" },
};

/** One page of a list, oldest first, as Sent orders both instances and events. */
function page<T>(all: T[], url: URL, max: number) {
  const limit = Math.min(Number(url.searchParams.get("limit") ?? 50), max);
  const start = Number(url.searchParams.get("cursor") ?? 0);
  const end = start + limit;
  return {
    items: all.slice(start, end),
    next_cursor: end < all.length ? String(end) : null,
  };
}
