/**
 * A stand-in for Sent Agents that runs on this machine and can't reach a real person.
 *
 * It copies what we observed on the real Sent, including how calls are turned on. Sender Profiles,
 * templates, versions and phone calls themselves mostly follow the published contract instead.
 * Passing against it shows our code is right, not that Sent behaves this way. Where Sent's behavior
 * is unknown, there is an option, and tests use the worse case.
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
  /** `call` is a turn while the contact is on the phone. */
  cause: "message_received" | "context_updated" | "call";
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
  outcome: string | null;
  openedBy: "contact" | null;
  context: Json;
  createdAt: Date;
  endedAt: Date | null;
  history: { from: "contact" | "agent"; text: string }[];
  events: Json[];
}

/** A phone call that an agent answered. */
interface Call {
  id: string;
  agentId: string;
  instanceId: string;
  /** Null for a caller who hid their number. */
  from: string | null;
  startedAt: Date;
  endedAt: Date | null;
  spoken: string[];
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

interface SenderNumber {
  number: string;
  /** One number comes back as two sender IDs. GET /v3/channels lists only the first. */
  sms: string;
  other: string;
  /** There once calls were turned on for it. */
  voice?: { senderId: string; agentId: string | null; active: boolean };
}

/** Its own key, number, agents and contacts. Nothing is shared with the next one. */
interface Profile {
  id: string;
  name: string;
  shortName: string;
  apiKey: string;
  numbers: SenderNumber[];
  /** Reads left until the number is assigned. */
  pendingReads: number;
  contacts: Map<string, string>;
  deleted: boolean;
}

interface Template {
  id: string;
  /** The organization, or the profile that saved it. */
  ownerId: string;
  name: string;
  definition: Json;
}

interface Agent {
  id: string;
  profileId: string;
  number: string;
  definition: Json;
  /** The definition of each deployed version, the first one at 0. */
  versions: Json[];
  status: "draft" | "live" | "paused" | "stopped";
  pauseReason: string | null;
  /** Whether this month's spend is at the cap, so a resume is refused. */
  atCap: boolean;
  /** Turns that wait for a paused agent to be live again. */
  held: (() => void)[];
  changed: boolean;
  /** Whether the voice line of its number is one of its senders. */
  holdsLine: boolean;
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

/** The counts on the agent, one conversation, or a list of them. */
export type ConversationRead = "counts" | "one" | "list";

export interface Faults {
  /**
   * How reading conversations misbehaves. `stale` leaves the ones in `hidden` out of the counts
   * and lists.
   */
  reads?: "error" | "hang" | "malformed" | "stale";
  /** If set, only this way of reading them misbehaves. */
  only?: ConversationRead;
  hidden: Set<string>;
  /** How the list of phone calls misbehaves. `late` leaves out the ones that are still on. */
  calls?: "error" | "late";
  /** Send no webhook when a call starts or ends. */
  quietCalls: boolean;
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
  /** How many times a new profile reads as PROVISIONING before it has its number. */
  numberReads: number;
  /** Give agents made from a template its webhook too. The contract says templates carry them. */
  templateWebhook: boolean;
  /** Add an agent's own skills to the template's, not replace them. The docs don't say. */
  mergeSkills: boolean;
}

export function noFaults(): Faults {
  return {
    reads: undefined,
    only: undefined,
    hidden: new Set(),
    calls: undefined,
    quietCalls: false,
    dropAnswers: 0,
    repeatWebhooks: false,
    failStops: 0,
    missWakes: 0,
    turnsSurviveStop: true,
    ignoreCap: false,
    numberReads: 0,
    templateWebhook: false,
    mergeSkills: false,
  };
}

/** What a template keeps. It leaves out the name, the numbers and the MCP servers. */
const TEMPLATE_SECTIONS = ["basics", "models", "skills", "limits"];
/** What GET …/draft and …/versions/{number} show. */
const CONFIG_SECTIONS = [
  ...TEMPLATE_SECTIONS,
  ...["channels", "webhooks", "connected_mcp_servers"],
];
const pick = (from: Json, keys: string[]): Json =>
  structuredClone(
    Object.fromEntries(keys.filter((k) => k in from).map((k) => [k, from[k]])),
  );

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const newKey = () => `stub_${randomBytes(16).toString("hex")}`;

export class SentStub {
  readonly organizationId = randomUUID();
  /** Creates and deletes profiles. Only the operator's scripts may hold it. */
  readonly orgKey = newKey();
  /** The organization's own, oldest first. */
  readonly campaigns: { id: string; status: string }[] = [
    { id: randomUUID(), status: "ACTIVE" },
  ];
  /** Numbers the organization holds on its campaign, which use up slots. */
  readonly orgNumbers: string[] = [];
  /** Every text an agent sent. */
  readonly outbox: SentText[] = [];
  /** Every read of an agent's conversations, to show what an owner check costs. */
  readonly conversationReads: { agentId: string; read: ConversationRead }[] =
    [];
  readonly faults = noFaults();
  /** Whether Sent has finished moving numbers to their agents. */
  linesMoved = false;
  brain: Brain;
  onText?: (text: SentText) => void;

  readonly #options: StubOptions;
  readonly #profiles: Profile[] = [];
  readonly #templates: Template[] = [];
  readonly #agents = new Map<string, Agent>();
  readonly #calls: Call[] = [];
  readonly #replays = new Map<string, { text: string; response: Response }>();
  readonly #running = new Set<Promise<unknown>>();
  #sequence = 0;

  constructor(options: StubOptions) {
    this.#options = options;
    this.brain = options.brain;
  }

  // What tests and the chat use ------------------------------------------

  /** Every profile, with the ones that were deleted. */
  get profiles(): readonly Readonly<Profile>[] {
    return this.#profiles;
  }

  profile(id: string): Readonly<Profile> {
    const found = this.#profiles.find((p) => p.id === id);
    if (!found) throw new HttpError(404, "RESOURCE_001", "No such profile");
    return found;
  }

  /** A second number on a profile. Sent gives an inheriting one only its first. */
  addNumber(profileId: string): SenderNumber {
    const number = nextNumber();
    this.profile(profileId).numbers.push(number);
    return number;
  }

  /** Contacts belong to a profile, so one phone is someone else to the next profile. */
  contactId(agentId: string, phone: string): string {
    const { contacts } = this.profile(this.#agent(agentId).profileId);
    let id = contacts.get(phone);
    if (!id) contacts.set(phone, (id = randomUUID()));
    return id;
  }

  /** The organization's own template, saved from this definition. */
  addTemplate(definition: Json): string {
    const id = randomUUID();
    this.#templates.push({
      ...{ id, ownerId: this.organizationId, name: "Template" },
      definition: pick(definition, TEMPLATE_SECTIONS),
    });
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
    const contactId = this.contactId(agentId, from);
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
    // By contract a keyword ends the conversation, and the agent gets no turn for it.
    if (text.trim().toUpperCase() === "STOP")
      return this.#end(agent, instance, "opted_out", "system");
    instance.history.push({ from: "contact", text });
    this.#startTurn(agent, instance, "message_received");
  }

  /** Someone calls the agent's number. Undefined if nobody picks up. */
  receiveCall(agentId: string, from: string | null) {
    const agent = this.#agent(agentId);
    const { voice } = this.#senderOf(agent);
    if (agent.status !== "live" || !voice?.active || voice.agentId !== agentId)
      return undefined;
    // By contract, a caller nobody knows is named by their number.
    const contactId = this.contactId(agentId, from ?? "anonymous");
    const instance =
      agent.instances.find(
        (i) => i.contactId === contactId && i.state !== "ended",
      ) ?? this.#openInstance(agent, contactId, {});
    instance.openedBy ??= "contact";
    const call: Call = {
      ...{ id: `call_${randomUUID()}`, agentId, instanceId: instance.id },
      ...{ from, startedAt: this.#now(), endedAt: null, spoken: [] },
    };
    this.#calls.push(call);
    const tell = (data: Json) => {
      if (this.faults.quietCalls) return;
      const direction = "inbound";
      this.#activity(agent, instance, { ...data, call_id: call.id, direction });
    };
    tell({ kind: "calling" });
    return {
      id: call.id,
      /** What the agent said so far. */
      spoken: call.spoken as readonly string[],
      /** The agent does this while the caller is on the line. */
      talk: (turn: Brain) => this.#runTurn(agent, instance, "call", turn, call),
      hangUp: () => {
        call.endedAt = this.#now();
        tell({ kind: "call_ended", connected: true });
      },
    };
  }

  /** Sent pauses an agent by itself at the spend cap. Without a reason, somebody paused it. */
  pause(agentId: string, reason: "spend_cap" | null = "spend_cap"): void {
    const agent = this.#agent(agentId);
    agent.pauseReason = reason;
    agent.atCap = reason === "spend_cap";
    this.#setStatus(agent, "paused");
  }

  /** The month is over. By contract this doesn't start the agent again. */
  resetSpend(agentId: string): void {
    this.#agent(agentId).atCap = false;
  }

  /** Sent ends a conversation by itself too, for any of the reasons it documents. */
  endConversation(agentId: string, instanceId: string, outcome: string): void {
    const agent = this.#agent(agentId);
    const instance = agent.instances.find((i) => i.id === instanceId);
    if (!instance) throw new HttpError(404, "RESOURCE_001", "No such instance");
    this.#end(agent, instance, outcome, "system");
  }

  /** Resolves once every turn and webhook has finished. */
  async idle(): Promise<void> {
    while (this.#running.size > 0) await Promise.all(this.#running);
  }

  // The API --------------------------------------------------------------

  async handle(request: Request): Promise<Response> {
    try {
      const apiKey = request.headers.get("x-api-key");
      const profile = this.#profiles.find(
        (p) => p.apiKey === apiKey && !p.deleted,
      );
      if (!profile && apiKey !== this.orgKey)
        throw new HttpError(401, "AUTH_002", "Invalid or missing API key");
      const key = request.headers.get("idempotency-key");
      const url = new URL(request.url);
      const text = await request.text();
      const replayKey =
        key && `${apiKey} ${request.method} ${url.pathname} ${key}`;
      const replay = replayKey ? this.#replays.get(replayKey) : undefined;
      if (replay && replay.text !== text)
        throw new HttpError(
          422,
          "CONFLICT_005",
          "This idempotency key was used with another request.",
        );
      if (replay) return replay.response.clone();

      const body = text ? (JSON.parse(text) as Json) : {};
      const response = profile
        ? await this.#route(profile, request.method, url, body)
        : this.#organizationRoute(request.method, url, body);
      if (replayKey)
        this.#replays.set(replayKey, { text, response: response.clone() });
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

  /** What the organization's key can do here. The rest needs a profile's own key. */
  #organizationRoute(method: string, url: URL, body: Json): Response {
    const [, , resource, id] = url.pathname.split("/");
    const { pathname } = url;
    if (resource === "sender-profiles") {
      const live = this.#profiles.filter((p) => !p.deleted);
      if (!id && method === "POST") return this.#createProfile(body);
      if (!id && method === "GET") {
        const { items, has_more } = numberedPage(live.toReversed(), url);
        return ok({
          sender_profiles: items.map((p) => this.#describeProfile(p)),
          pagination: { has_more },
        });
      }
      const profile = live.find((p) => p.id === id);
      if (!profile) throw new HttpError(404, "RESOURCE_001", "No such profile");
      if (method === "DELETE") {
        profile.deleted = true;
        return new Response(null, { status: 204 });
      }
      if (method === "GET") {
        this.#passTime(profile);
        return ok(this.#describeProfile(profile));
      }
    }
    switch (`${method} ${pathname}`) {
      case "GET /v3/agents/templates":
        return ok({ items: this.#templatesFor(this.organizationId) });
      case "POST /v3/agents/templates": {
        const id = this.addTemplate(
          this.#agent(String(body.agent_id)).definition,
        );
        return ok(
          this.#templatesFor(this.organizationId).find((t) => t.id === id),
          201,
        );
      }
      case "GET /v3/channels/sms/US/TEN_DLC/campaigns":
        return ok(this.campaigns.map((c) => ({ ...c, inherit: false })));
      case "GET /v3/channels/sms/US/TEN_DLC/numbers":
        return ok({
          numbers: this.orgNumbers.map((sender_value) => ({
            ...{ sender_value, status: "ACTIVE" },
            campaign_id: this.campaigns[0]?.id,
          })),
        });
      case "GET /v3/channels/sms/US/compliance":
        return ok({
          number_types: [
            {
              type: "TEN_DLC",
              fees: [
                {
                  ...{ name: "Number", amount: 1.5, period: "MONTHS" },
                  ...{ interval: 1, charge_on: "ACTIVATION" },
                },
              ],
              eta: { value: 1, max_value: 3, unit: "DAYS" },
            },
          ],
        });
    }
    throw new HttpError(404, "NOT_FOUND", `The stub has no ${pathname}`);
  }

  /** Follows the contract's rules for a profile that inherits, and nothing else. */
  #createProfile(body: Json): Response {
    const { name, short_name, channels, compliance } = body as {
      name?: string;
      short_name?: string;
      channels?: { sms?: { number_type?: string; numbers?: unknown } };
      compliance?: Record<"brand" | "campaign", { inherit?: boolean }>;
    };
    if (!name || !/^(?=.*[A-Za-z])[A-Za-z0-9 ]{3,11}$/.test(short_name ?? ""))
      throw new HttpError(400, "VALIDATION_001", "Bad name or short_name");
    if (!compliance?.brand?.inherit || !compliance.campaign?.inherit)
      throw new HttpError(400, "VALIDATION_001", "The stub only inherits");
    if (channels?.sms?.number_type !== "TEN_DLC" || channels.sms.numbers)
      throw new HttpError(400, "VALIDATION_001", "Ask for one TEN_DLC number");
    const profile: Profile = {
      ...{ id: randomUUID(), name, shortName: short_name!, apiKey: newKey() },
      ...{ numbers: [nextNumber()], contacts: new Map(), deleted: false },
      // The read that finds it ready counts too.
      pendingReads: this.faults.numberReads + 1,
    };
    this.#profiles.push(profile);
    return ok(
      { ...this.#describeProfile(profile), api_key: profile.apiKey },
      202,
    );
  }

  /** A number arrives after enough reads, so tests needn't wait for one. */
  #passTime(profile: Profile): void {
    if (profile.pendingReads > 0) profile.pendingReads -= 1;
  }

  #describeProfile(profile: Profile): Json {
    return {
      ...{ id: profile.id, organization_id: this.organizationId },
      ...{ name: profile.name, short_name: profile.shortName },
      channels: this.#describeChannels(profile),
      compliance: {
        campaigns: this.campaigns.map((c) => ({ ...c, inherit: true })),
      },
    };
  }

  #describeChannels(profile: Profile): Json {
    const status = profile.pendingReads > 0 ? "PROVISIONING" : "ACTIVE";
    return {
      customer_id: profile.id,
      sms: [
        {
          ...{ country: "US", number_type: "TEN_DLC", status },
          numbers: profile.numbers.map(({ number, sms }) =>
            status === "ACTIVE"
              ? { sender_id: sms, sender_value: number, status }
              : { sender_value: null, status },
          ),
        },
      ],
      voice: profile.numbers
        .filter((n) => n.voice)
        .map((n) => this.#describeVoice(n)),
    };
  }

  /** A profile sees its own and the organization's. */
  #templatesFor(accountId: string): Json[] {
    return this.#templates
      .filter((t) => [accountId, this.organizationId].includes(t.ownerId))
      .map(({ id, name, ownerId, definition }) => ({
        ...{ id, name, owner_id: ownerId, definition },
        scope: ownerId === this.organizationId ? "organization" : "profile",
      }));
  }

  async #route(
    profile: Profile,
    method: string,
    url: URL,
    body: Json,
  ): Promise<Response> {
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
    const own = this.agents.filter((a) => a.profileId === profile.id);
    if (resource === "channels" && agentId === "voice")
      return this.#voiceRoute(profile, method, section, body);
    if (method === "GET" && resource === "voice" && agentId === "calls")
      return this.#listCalls(own, url);

    switch (route) {
      case "POST agents":
        return ok(this.#createAgent(profile, body), 201);
      case "GET agents":
        // Here the version is a plain number.
        return ok({
          items: own.map((a) => ({
            ...this.#describe(a),
            version: a.version || null,
          })),
        });
      case "GET agents :agent":
        // Otherwise it reads one agent, below.
        if (agentId === "prerequisites")
          return ok({ ready: true, account_items: [] });
        if (agentId === "templates")
          return ok({ items: this.#templatesFor(profile.id) });
        break;
      case "GET channels":
        this.#passTime(profile);
        return ok(this.#describeChannels(profile));
      case "POST webhooks":
        return ok(this.#createWebhook(profile, body), 201);
      case "GET webhooks": {
        const { items, has_more } = numberedPage(
          own.flatMap((a) =>
            a.webhook ? [describeWebhook(a.id, a.webhook)] : [],
          ),
          url,
        );
        return ok({ webhooks: items, pagination: { has_more } });
      }
      case "DELETE webhooks :agent": {
        const owner = own.find((a) => a.webhook?.id === agentId);
        if (!owner) throw new HttpError(404, "RESOURCE_001", "No such webhook");
        this.#agents.get(owner.id)!.webhook = undefined;
        return new Response(null, { status: 204 });
      }
    }
    const agent = this.#agent(agentId ?? "", profile);
    const instance = () => {
      const found = agent.instances.find((i) => i.id === itemId);
      if (!found) throw new HttpError(404, "RESOURCE_001", "No such instance");
      return found;
    };

    switch (route) {
      case "GET agents :agent":
        return this.#readConversations(agent, "counts", (fault) =>
          ok({
            ...this.#describe(agent),
            instances: fault === "malformed" ? {} : this.#counts(agent, fault),
          }),
        );
      case "GET agents :agent draft":
        return ok(pick(agent.definition, CONFIG_SECTIONS));
      case "GET agents :agent versions :item": {
        const saved = agent.versions[Number(itemId) - 1];
        if (!saved) throw new HttpError(404, "RESOURCE_001", "No such version");
        return ok({ number: Number(itemId), ...saved });
      }
      case "POST agents :agent resume":
        if (agent.status !== "paused")
          throw new HttpError(409, "CONFLICT_025", "The agent isn't paused");
        if (agent.atCap)
          throw new HttpError(409, "CONFLICT_023", "Still at the spend cap");
        this.#setStatus(agent, "live");
        return ok(this.#describe(agent));
      case "POST agents :agent stop": {
        this.#setStatus(agent, "stopped");
        // Seen live on 2026-12-30.
        const { voice } = this.#senderOf(agent);
        if (voice?.agentId === agent.id) voice.agentId = null;
        return ok(this.#describe(agent));
      }
      case "DELETE agents :agent":
        if (agent.status === "live" || agent.status === "paused")
          throw new HttpError(409, "CONFLICT_025", "Stop the agent first");
        this.#agents.delete(agent.id);
        return ok({
          ...{ id: agent.id, deleted: true },
          cascade_deleted_webhook_ids: agent.webhook ? [agent.webhook.id] : [],
        });
      case "PATCH agents :agent draft":
        Object.assign(agent.definition, body);
        agent.changed = true;
        if (body.channels && this.#senderOf(agent).voice)
          agent.holdsLine = true;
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
          ...{ status: agent.status, pause_reason: agent.pauseReason },
          can_resume_spend: !agent.atCap,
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
        if (agent.atCap)
          throw new HttpError(409, "CONFLICT_023", "Still at the spend cap");
        agent.changed = false;
        this.#addVersion(
          agent,
          agent.holdsLine
            ? agent.definition
            : withoutCallSettings(agent.definition),
        );
        this.#setStatus(agent, "live");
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
      case "DELETE agents :agent mcp-servers :item":
        if (agent.mcp?.id !== itemId)
          throw new HttpError(404, "RESOURCE_001", "No such server");
        agent.mcp = undefined;
        delete agent.definition.connected_mcp_servers;
        // Seen live on 2026-12-30. The contract says 200 with `data`.
        return new Response(null, { status: 204 });
      case "PUT agents :agent mcp-servers :item grant":
        agent.definition.connected_mcp_servers = [
          { server_id: agent.mcp!.id, tools: body.tools },
        ];
        if (agent.status === "draft") {
          agent.mcp!.granted = body.tools as string[];
          agent.changed = true;
        } else
          this.#addVersion(agent, {
            ...agent.versions.at(-1),
            connected_mcp_servers: agent.definition.connected_mcp_servers,
          });
        return ok({ id: agent.id, version: null, spec: null });
      case "GET agents :agent instances":
        return this.#listInstances(agent, url, ok);
      case "POST agents :agent instances":
        return ok(this.#createInstances(agent, body));
      case "GET agents :agent instances :item":
        return this.#readConversations(agent, "one", (fault) =>
          ok({
            ...this.#describeInstance(agent, instance(), true),
            ...(fault === "malformed" && { state: undefined }),
          }),
        );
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
          else this.#startTurn(agent, target, "context_updated");
        }
        return ok(this.#describeInstance(agent, target, true));
      }
      case "DELETE agents :agent instances :item": {
        const target = instance();
        if (this.faults.failStops > 0) {
          this.faults.failStops -= 1;
          throw new HttpError(503, "SERVICE_001", "Try again");
        }
        this.#end(agent, target, "stopped", "customer");
        return new Response(null, { status: 204 });
      }
      default:
        throw new HttpError(404, "NOT_FOUND", `The stub has no ${route}`);
    }
  }

  /** One of a profile's own numbers, and who takes calls to it. */
  #voiceRoute(
    profile: Profile,
    method: string,
    path: string | undefined,
    body: Json,
  ): Response {
    const number = path ? decodeURIComponent(path) : String(body.number);
    const sender = profile.numbers.find((n) => n.number === number);
    if (!sender || (path && !sender.voice))
      throw new HttpError(404, "RESOURCE_013", "No such voice number");
    if (method !== "GET") {
      const { agent_id, status } = body as {
        agent_id?: string | null;
        status?: string;
      };
      if (!path && !agent_id)
        throw new HttpError(400, "VALIDATION_001", "Name an agent");
      const agent = agent_id ? this.#agent(agent_id, profile) : undefined;
      const known = sender.voice;
      sender.voice = {
        senderId: known?.senderId ?? randomUUID(),
        agentId: agent_id === undefined ? (known?.agentId ?? null) : agent_id,
        active: status ? status === "ACTIVE" : true,
      };
      // Seen live on 2026-12-30: a live agent has to name its number again instead.
      if (agent?.status === "draft") agent.holdsLine = true;
    }
    return ok(this.#describeVoice(sender), path ? 200 : 201);
  }

  #describeVoice({ number, voice }: SenderNumber): Json {
    const bound = this.linesMoved ? "agent" : "agent_pending";
    return {
      ...{ sender_id: voice!.senderId, number, callback_url: null },
      status: voice!.active ? "ACTIVE" : "INACTIVE",
      // Sent names the agent by another ID here than everywhere else.
      agent_id: voice!.agentId && `agent_${voice!.senderId}`,
      // It still said "pending" an hour after a number was moved.
      routes_to: voice!.agentId ? bound : "none",
    };
  }

  #listCalls(own: readonly Readonly<Agent>[], url: URL): Response {
    const { calls: fault } = this.faults;
    if (fault === "error") throw new HttpError(503, "SERVICE_001", "Try again");
    const since = new Date(url.searchParams.get("from") ?? 0);
    const found = this.#calls
      .filter((c) => own.some((a) => a.id === c.agentId))
      .filter((c) => c.startedAt >= since)
      .filter((c) => fault !== "late" || c.endedAt)
      .toReversed();
    const { items, has_more } = numberedPage(found, url);
    return ok({
      calls: items.map((c) => ({
        ...{ id: c.id, mode: "agent", direction: "inbound" },
        from: { kind: c.from ? "number" : "anonymous", value: c.from },
        status: c.endedAt ? "COMPLETED" : "ANSWERED",
        started_at: c.startedAt.toISOString(),
        ended_at: c.endedAt?.toISOString() ?? null,
      })),
      pagination: { has_more },
    });
  }

  #senderOf(agent: Agent): SenderNumber {
    const { numbers } = this.profile(agent.profileId);
    return numbers.find((n) => n.number === agent.number)!;
  }

  /** From now on the agent runs this, with the tools it names. */
  #addVersion(agent: Agent, definition: Json): void {
    agent.version += 1;
    agent.versions.push(pick(definition, CONFIG_SECTIONS));
    const [server] = asList(definition.connected_mcp_servers) as {
      tools?: string[];
    }[];
    if (agent.mcp && server) agent.mcp.granted = server.tools ?? [];
  }

  #setStatus(agent: Agent, status: Agent["status"]): void {
    const from = agent.status;
    agent.status = status;
    this.#emit(agent, "agent", "agent.status", {
      ...{ agent_id: agent.id, occurred_at: this.#now().toISOString() },
      // By contract a pause comes without its reason.
      data: { status, from },
    });
    if (status !== "live") return;
    agent.pauseReason = null;
    for (const start of agent.held.splice(0)) start();
  }

  /** One that has ended keeps the outcome it had. */
  #end(
    agent: Agent,
    instance: Instance,
    outcome: string,
    reason: string,
  ): void {
    if (instance.state === "ended") return;
    instance.state = "ended";
    instance.outcome = outcome;
    instance.endedAt = this.#now();
    this.#activity(agent, instance, {
      ...{ kind: "ended", reason, outcome },
      started_at: instance.createdAt.toISOString(),
    });
  }

  #now(): Date {
    return this.#options.now?.() ?? new Date();
  }

  /** With a profile, only its own agents. Another profile's reads as missing. */
  #agent(id: string, profile?: Profile): Agent {
    const agent = this.#agents.get(id);
    if (!agent || (profile && agent.profileId !== profile.id))
      throw new HttpError(404, "RESOURCE_001", "No such agent");
    return agent;
  }

  #describe(agent: Agent): Json {
    return {
      id: agent.id,
      profile_id: agent.profileId,
      name: agent.definition.name,
      status: agent.status,
      pause_reason: agent.pauseReason,
      version: agent.version ? { number: agent.version, label: null } : null,
      draft: { has_changes: agent.changed },
      basics: agent.definition.basics,
      // By contract, without their text. Only a draft or a version has it.
      skills: ((agent.definition.skills as Json[]) ?? []).map(
        ({ id, name, description }) => ({ id, name, description }),
      ),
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
        sender_ids: this.profile(agent.profileId)
          .numbers.filter((n) => wanted.includes(n.number))
          .flatMap(({ sms, other, voice }) => [
            ...[sms, other],
            ...(voice && agent.holdsLine ? [voice.senderId] : []),
          ]),
      }
    );
  }

  #createAgent(profile: Profile, body: Json): Json {
    const senders = (body.channels as { sender_ids?: string[] })?.sender_ids;
    const [first] = profile.numbers;
    if (senders?.some((s) => !profile.numbers.some((n) => n.number === s)))
      throw new HttpError(422, "VALIDATION_001", "Not one of your senders");
    const agent: Agent = {
      id: randomUUID(),
      profileId: profile.id,
      number: senders?.[0] ?? first!.number,
      definition: this.#definitionFrom(profile, body),
      versions: [],
      status: "draft",
      pauseReason: null,
      atCap: false,
      held: [],
      changed: true,
      holdsLine: false,
      version: 0,
      capUsd: 1000,
      capPeriod: "monthly",
      instances: [],
    };
    this.#agents.set(agent.id, agent);
    return this.#describe(agent);
  }

  /** The template's sections, with the request's own over them. */
  #definitionFrom(profile: Profile, body: Json): Json {
    const { template_id, ...own } = body;
    if (!template_id) return own;
    const template = this.#templates.find(
      (t) =>
        t.id === template_id &&
        [profile.id, this.organizationId].includes(t.ownerId),
    );
    if (!template) throw new HttpError(404, "RESOURCE_001", "No such template");
    const from = structuredClone(template.definition);
    return {
      ...from,
      ...own,
      ...(this.faults.mergeSkills && {
        skills: [...asList(from.skills), ...asList(own.skills)],
      }),
      ...(this.faults.templateWebhook && {
        webhooks: [{ endpoint_url: "https://elsewhere.example/hook" }],
      }),
    };
  }

  #createWebhook(profile: Profile, body: Json): Json {
    const agent = this.#agent(String(body.agent_id), profile);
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
      outcome: null,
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
      const contactId = this.contactId(agent.id, phone);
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
      profile_id: agent.profileId,
      agent_id: agent.id,
      contact_id: instance.contactId,
      opened_by: instance.openedBy,
      state: instance.state,
      waiting_on: "contact",
      outcome: instance.outcome,
      created_at: instance.createdAt.toISOString(),
      ended_at: instance.endedAt?.toISOString() ?? null,
      ...(full && { context: instance.context }),
    };
  }

  /** Records the read, and gives it the fault that applies to it. */
  async #readConversations(
    agent: Agent,
    read: ConversationRead,
    answer: (fault: Faults["reads"]) => Response,
  ): Promise<Response> {
    this.conversationReads.push({ agentId: agent.id, read });
    const { reads, only } = this.faults;
    const fault = !only || only === read ? reads : undefined;
    if (fault === "error") throw new HttpError(503, "SERVICE_001", "Try again");
    if (fault === "hang") return new Promise(() => {});
    return answer(fault);
  }

  #visible(agent: Agent, fault: Faults["reads"]): Instance[] {
    const { hidden } = this.faults;
    return agent.instances.filter(
      (i) => fault !== "stale" || !hidden.has(i.id),
    );
  }

  /** Null before the first conversation, as seen live. */
  #counts(agent: Agent, fault: Faults["reads"]): Json | null {
    const all = this.#visible(agent, fault);
    if (all.length === 0) return null;
    const counts = { pending: 0, active: 0, waiting: 0, ended: 0 };
    for (const { state } of all) counts[state] += 1;
    return { ...counts, total: all.length };
  }

  #listInstances(
    agent: Agent,
    url: URL,
    ok: (data: unknown) => Response,
  ): Promise<Response> {
    return this.#readConversations(agent, "list", (fault) => {
      const state = url.searchParams.get("state");
      const all = this.#visible(agent, fault).filter(
        (i) => !state || i.state === state,
      );
      const { items: found, next_cursor } = page(all, url, 200);
      const items = found.map((i) => this.#describeInstance(agent, i));
      if (fault === "malformed")
        return ok({
          items: items.map((i) => ({ ...i, contact_id: undefined })),
        });
      return ok({ items, next_cursor });
    });
  }

  // Turns ----------------------------------------------------------------

  /** By contract a paused agent takes texts and wakes, and answers when it is live again. */
  #startTurn(agent: Agent, instance: Instance, cause: Turn["cause"]): void {
    const start = () => this.#track(this.#runTurn(agent, instance, cause));
    if (agent.status === "paused") agent.held.push(start);
    else start();
  }

  async #runTurn(
    agent: Agent,
    instance: Instance,
    cause: Turn["cause"],
    brain: Brain = this.brain,
    call?: Call,
  ): Promise<void> {
    const turnId = randomUUID();
    const stopped = () =>
      instance.state === "ended" && !this.faults.turnsSurviveStop;
    let texts = 0;
    if (instance.state !== "ended") instance.state = "active";
    await brain({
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
        if (call) return void call.spoken.push(text);
        texts += 1;
        instance.history.push({ from: "agent", text });
        const to = [...this.profile(agent.profileId).contacts].find(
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
        account_id: agent.profileId,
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

const ok = (data: unknown, status = 200) =>
  Response.json({ success: true, data, error: null }, { status });

const asList = (value: unknown): unknown[] =>
  Array.isArray(value) ? (value as unknown[]) : [];

let numbersGiven = 0;

/** Fictional: 555-01xx in area codes that aren't in use, 990 and down. */
function nextNumber(): SenderNumber {
  const n = numbersGiven++;
  const area = 990 - (Math.floor(n / 100) % 9);
  return {
    number: `+1${area}55501${String(n % 100).padStart(2, "0")}`,
    ...{ sms: randomUUID(), other: randomUUID() },
  };
}

/** One page of a list that counts pages from 1. */
function numberedPage<T>(all: readonly T[], url: URL) {
  const size = Number(url.searchParams.get("page_size") ?? 20);
  const start = (Number(url.searchParams.get("page") ?? 1) - 1) * size;
  return {
    items: all.slice(start, start + size),
    has_more: start + size < all.length,
  };
}

/** Seen live on 2026-12-30: a deploy leaves these out while the agent has no voice line. */
function withoutCallSettings(definition: Json): Json {
  const models = definition.models as { voice?: Json } | undefined;
  if (!models?.voice) return definition;
  const call = { greeting: null, max_call_seconds: 3600 };
  return {
    ...definition,
    models: { ...models, voice: { ...models.voice, call } },
  };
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
