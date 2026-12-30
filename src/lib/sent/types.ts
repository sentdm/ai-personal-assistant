import "server-only";
/**
 * Request types for the Sent v3 API, limited to the operations this app uses.
 * Source: https://docs.sent.dm/api/openapi/v3, read 2026-12-30.
 */

export type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

/** Simulates the change. Agents endpoints don't have this and refuse it with a 400. */
export interface Sandboxable {
  sandbox?: boolean;
}

export interface PageQuery {
  /** Starts at 1. */
  page?: number;
  /** Sender Profiles allow at most 100, webhooks 250. */
  page_size?: number;
}

// Sender Profiles --------------------------------------------------------

/** `{ inherit: true }` uses the organization's. Send nothing else beside it. */
export interface Inherit {
  inherit: true;
}

export interface CreateSenderProfileRequest extends Sandboxable {
  name: string;
  /** SMS sender ID: 3 to 11 ASCII letters, digits or spaces, with at least one letter. */
  short_name: string;
  description?: string;
  agent_template_id?: string;
  billing?: { inherit: boolean };
  notifications?:
    "ORGANIZATION" | "SENDER_PROFILE" | "ORGANIZATION_AND_SENDER_PROFILE";
  channels?: {
    sms?: {
      country: string;
      number_type: "TEN_DLC" | "10DLC" | "LOCAL" | "ALPHANUMERIC";
      /** Required for ALPHANUMERIC. Omit it for numbers Sent assigns. */
      sender_value?: string;
      area_codes?: string[];
      /** At most 49 in all. A profile that inherits its campaign keeps one. */
      numbers?: { area_code?: string; quantity?: number }[];
    };
  };
  /** This app only inherits. The contract also accepts a profile's own brand and campaign. */
  compliance?: { brand?: Inherit; campaign?: Inherit };
}

// Agents -----------------------------------------------------------------

export type AgentMode = "reactive" | "proactive";
export type DecisionPolicy =
  "auto" | "confirm" | "confirm_messages" | "confirm_calls";
export type KeySource = "sent" | "agent";

export interface CallParty {
  kind: "user" | "number" | "conference" | "agent";
  value: string;
  name?: string;
}

export interface AgentSkill {
  id: string;
  name: string;
  description?: string;
  markdown: string;
}

/**
 * The versioned sections of an agent. On a draft patch, lists replace what was there and
 * omitted object fields are kept.
 */
export interface AgentDefinition {
  basics?: {
    goal?: string | null;
    mode?: AgentMode | null;
    decisions?: DecisionPolicy | null;
  };
  channels?: {
    /** Sender UUIDs or E.164 numbers owned by the same profile. */
    sender_ids?: string[];
    numbers_on_demand?: boolean;
    templates_on_demand?: boolean;
  };
  models?: {
    orchestrator?: {
      provider: "anthropic" | "openai" | "google" | "openrouter";
      model: string;
      key_source?: KeySource;
    } | null;
    voice?: {
      provider: "openai" | "google" | "phonic";
      model: string;
      voice?: string | null;
      language?: string | null;
      key_source?: KeySource;
      call?: {
        greeting?: string | null;
        tools?: ("hangup" | "transfer" | "hold" | "send_dtmf")[];
        transfer_targets?: CallParty[];
        fallback?: CallParty | null;
        /** 60 to 14400. */
        max_call_seconds?: number;
      } | null;
    } | null;
  };
  connected_mcp_servers?: { server_id: string; tools?: string[] }[];
  skills?: AgentSkill[];
  limits?: {
    lifetime?:
      | { type: "continuous" | "workload" }
      | { type: "until"; /** ISO 8601. */ ends_at: string }
      | null;
  };
  /** What the next version is called. At most 80 characters. */
  label?: string;
}

/**
 * Create from explicit JSON. The contract also takes a top-level `goal`, which hands the
 * draft to Composer. That path is asynchronous and can stop to ask questions, so it is left
 * out here on purpose. The agent's own prompt is `basics.goal`.
 */
export interface CreateAgentRequest extends AgentDefinition {
  name: string;
  /** A single emoji. */
  icon?: string;
  /** Start from this agent template. The sections sent beside it override the template's. */
  template_id?: string;
}

export interface CreateAgentTemplateRequest {
  /** Sent refuses with 409 VALIDATION_001 while the agent's definition is being written. */
  agent_id: string;
  /** At most 120 characters. */
  name?: string;
  /** At most 500 characters. */
  description?: string;
}

export interface UpdateGuardrailsRequest {
  /** USD with at most two decimals, or null to remove the cap. New agents start at $1,000. */
  overall_spend_cap_usd?: number | null;
  overall_spend_cap_period?: "monthly" | "total";
  /** Reaching this ends that contact's instance. */
  contact_spend_cap_usd?: number | null;
}

// MCP servers ------------------------------------------------------------

export interface RegisterMcpServerRequest {
  name: string;
  /** HTTPS, 8 to 2,048 characters. */
  url: string;
  /** This agent's own token. Never share one between agents. */
  api_key?: string;
}

export interface GrantToolsRequest {
  /** The complete list. An empty list revokes everything. */
  tools: string[];
  label?: string;
}

// Instances --------------------------------------------------------------

/** What the agent is told about the contact. At most 16 KB, and `call` is reserved by Sent. */
export type InstanceContext = JsonObject & { call?: never };

export type NewInstance = { context?: InstanceContext } & (
  | { phone_number: string; contact_id?: never }
  | { contact_id: string; phone_number?: never }
);

export interface CreateInstancesRequest {
  /** Separate from the HTTP Idempotency-Key. Reusing it returns the original batch. */
  idempotency_key?: string;
  /** 1 to 1,000. */
  instances: NewInstance[];
}

export interface UpdateInstanceRequest {
  /** Replaces the whole object. */
  context: InstanceContext;
  /** Asks for a turn. It can be missed, so track the outcome through webhooks. */
  wake?: boolean;
}

export interface CursorQuery {
  cursor?: string;
  /** 1 to 200, or 500 for instance events. */
  limit?: number;
}

export interface ListInstancesQuery extends CursorQuery {
  /** Exact-match state filter verified in L4 (2026-12-26). `open` returns `[]`. */
  state?: "pending" | "active" | "waiting" | "ended" | (string & {});
}

// Decisions --------------------------------------------------------------

export interface ListDecisionsQuery extends CursorQuery {
  status?: "pending" | "confirmed" | "rejected" | "expired";
  instance_id?: string;
}

export interface AnswerDecisionRequest {
  status: "confirmed" | "rejected";
  /** The agent reads it. At most 1,000 characters. */
  reason?: string;
}

// Channels and webhooks --------------------------------------------------

export interface ListCallsQuery extends Required<PageQuery> {
  /** ISO 8601. Only calls that started then or later. */
  from?: string;
}

export interface AddVoiceNumberRequest extends Sandboxable {
  /** A number the account holds. Leaving it out would buy a new one, so it is required here. */
  number: string;
  callback_url?: string;
  /** A Sent agent UUID or voice agent ID. */
  agent_id?: string;
}

export interface UpdateVoiceNumberRequest extends Sandboxable {
  status?: "ACTIVE" | "INACTIVE";
  /** Only true is accepted. */
  default_for_app_calls?: true;
  /** Null is meant to clear it. The contract allows null but doesn't say what it does. */
  callback_url?: string | null;
  /** A Sent agent UUID or voice agent ID. Null unbinds it. */
  agent_id?: string | null;
}

export type WebhookFamily =
  "agent" | "call" | "channel" | "contact" | "link" | "message" | "templates";

export interface CreateWebhookRequest extends Sandboxable {
  display_name: string;
  endpoint_url: string;
  event_types: WebhookFamily[];
  event_filters?: Partial<Record<WebhookFamily, string[]>>;
  /** Also deliver every Sender Profile's events, signed with the same secret. */
  is_inheritable?: boolean;
  /** Limit to one agent. Can't be combined with is_inheritable. */
  agent_id?: string;
}

// Messages ---------------------------------------------------------------

/**
 * A plain text. The contract also takes templates and other channels. The sender is required
 * here because the profile holds a number we must never text from.
 */
export interface SendTextRequest extends Sandboxable {
  to: string[];
  text: string;
  channel: ["sms"];
  channels: { sms: [{ from: string[] }] };
}
