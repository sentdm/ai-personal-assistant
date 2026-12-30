import "server-only";
/**
 * Response schemas for the Sent v3 API. They check the fields this app relies on and keep
 * everything else. Sent can send null or leave a field out, so optional fields accept both.
 * Source: https://docs.sent.dm/api/openapi/v3, read 2026-12-26.
 */
import { z } from "zod";

const id = z.string().min(1);
const text = z.string().nullish();
const usd = z.number().nullish();

const smsNumberSchema = z.looseObject({
  /** Null until the number is assigned. */
  sender_id: text,
  sender_value: text,
  area_code: text,
  /** ACTIVE, PROVISIONING or INACTIVE. */
  status: text,
  campaign_id: text,
});

export const voiceNumberSchema = z.looseObject({
  sender_id: text,
  number: id,
  status: text,
  agent_id: text,
  callback_url: text,
  /** `agent`, or `agent_pending` while the number is still moving. */
  routes_to: text,
});

export const addedVoiceNumberSchema = voiceNumberSchema.extend({
  /** Signs callback questions. Shown once. Put it in the vault. */
  callback_secret: text,
});

const callPartySchema = z.looseObject({
  /** `number`, or `anonymous` for a caller who hid theirs. */
  kind: text,
  value: text,
});

export const voiceCallSchema = z.looseObject({
  id,
  /** INITIATED, RINGING, ANSWERED, COMPLETED, FAILED, NO_ANSWER or REJECTED. */
  status: text,
  from: callPartySchema.nullish(),
  started_at: text,
  /** Null while the call is on. */
  ended_at: text,
});

export const voiceCallsSchema = z.looseObject({
  /** Most recent first. */
  calls: z.array(voiceCallSchema),
  pagination: z.looseObject({ has_more: z.boolean().nullish() }).nullish(),
});

export const channelsSchema = z.looseObject({
  customer_id: text,
  sms: z
    .array(
      z.looseObject({
        country: text,
        number_type: text,
        status: text,
        reason_code: text,
        reason: text,
        numbers: z.array(smsNumberSchema).nullish(),
      }),
    )
    .nullish(),
  voice: z.array(voiceNumberSchema).nullish(),
});

/**
 * ASSUMED for GET …/TEN_DLC/campaigns, which the contract types only as `object`. The names come
 * from its prose. A Sender Profile reports the same fields under `compliance.campaigns`.
 */
export const campaignSchema = z.looseObject({
  id,
  /** ACTIVE, PENDING_REVIEW, ACTION_NEEDED, DECLINED or INACTIVE. */
  status: text,
  /** True for one that belongs to the organization above. */
  inherit: z.boolean().nullish(),
});

export const campaignsSchema = z.array(campaignSchema);

export const marketNumbersSchema = z.looseObject({
  numbers: z.array(smsNumberSchema),
});

/** What a market costs and asks for. It says nothing about the account. */
export const marketRulesSchema = z.looseObject({
  number_types: z.array(
    z.looseObject({
      type: text,
      fees: z
        .array(
          z.looseObject({
            name: text,
            amount: usd,
            /** ONETIME, DAYS, WEEKS, MONTHS or YEARS. */
            period: text,
            interval: z.number().nullish(),
            charge_on: text,
          }),
        )
        .nullish(),
      /** How long this type usually takes to go live. */
      eta: z
        .looseObject({
          value: z.number().nullish(),
          max_value: z.number().nullish(),
          unit: text,
        })
        .nullish(),
    }),
  ),
});

export const senderProfileSchema = z.looseObject({
  id,
  organization_id: text,
  name: text,
  short_name: text,
  channels: channelsSchema.nullish(),
  compliance: z
    .looseObject({ campaigns: z.array(campaignSchema).nullish() })
    .nullish(),
});

const paginationSchema = z.looseObject({ has_more: z.boolean().nullish() });

export const senderProfilesSchema = z.looseObject({
  sender_profiles: z.array(senderProfileSchema),
  pagination: paginationSchema.nullish(),
});

export const createdSenderProfileSchema = senderProfileSchema.extend({
  /** Shown once, here only. Put it in the vault before doing anything else. */
  api_key: text,
});

const connectedServers = z
  .array(z.looseObject({ server_id: id, tools: z.array(z.string()).nullish() }))
  .nullish();

export const agentSchema = z.looseObject({
  id,
  profile_id: text,
  name: text,
  /** draft, live, paused, stopped or archived. */
  status: z.string(),
  pause_reason: text,
  version: z.looseObject({ number: z.number(), label: text }).nullish(),
  draft: z
    .looseObject({ has_changes: z.boolean().nullish(), label: text })
    .nullish(),
  basics: z.looseObject({ mode: text, decisions: text }).nullish(),
  channels: z
    .looseObject({
      sender_ids: z.array(z.string()).nullish(),
      numbers_on_demand: z.boolean().nullish(),
      templates_on_demand: z.boolean().nullish(),
    })
    .nullish(),
  /** Its conversations. The contract gives no fields, and Sent answers null before the first. */
  instances: z
    .looseObject({ ended: z.number(), total: z.number() })
    .nullish()
    // Only the owner check reads this, and it refuses without it.
    .catch(undefined),
  connected_mcp_servers: connectedServers,
});

/**
 * ASSUMED for GET …/draft and …/versions/{number}, which the contract types only as `object`.
 * Its prose lists these sections and says skills come "with their whole text". GET /v3/agents/{id}
 * leaves that text out, so a skill without `markdown` is an error here, not a blank.
 */
export const agentConfigSchema = z.looseObject({
  basics: z.looseObject({ goal: text, mode: text, decisions: text }).nullish(),
  skills: z
    .array(
      z.looseObject({
        id: text,
        name: id,
        description: text,
        markdown: z.string(),
      }),
    )
    .nullish(),
  models: z
    .looseObject({
      orchestrator: z
        .looseObject({ provider: text, model: text, key_source: text })
        .nullish(),
      /** Sent adds one of its own to a draft that has none. */
      voice: z
        .looseObject({ provider: text, model: text, call: z.unknown() })
        .nullish(),
    })
    .nullish(),
  connected_mcp_servers: connectedServers,
  /** Not in the prose, but a template carries them. */
  webhooks: z.array(z.unknown()).nullish(),
});

export const agentTemplateSchema = z.looseObject({
  id,
  /** `organization` reaches every Sender Profile. `profile` is one profile's own. */
  scope: text,
  name: text,
});

export const agentTemplatesSchema = z.looseObject({
  items: z.array(agentTemplateSchema),
});

/** GET /v3/agents. The endpoint isn't paginated. */
export const agentListSchema = z.looseObject({
  items: z.array(
    z.looseObject({
      id,
      name: text,
      status: z.string(),
      channels: z
        .looseObject({ sender_ids: z.array(z.string()).nullish() })
        .nullish(),
      version: z.number().nullish(),
    }),
  ),
});

export const deletedAgentSchema = z.looseObject({
  id,
  deleted: z.boolean(),
  cascade_deleted_webhook_ids: z.array(z.string()).nullish(),
  webhook_cleanup_incomplete: z.boolean().nullish(),
});

const readinessIssues = z
  .array(z.looseObject({ field: text, text, code: text }))
  .nullish();

const accountItems = z
  .array(z.looseObject({ name: text, text, account: text, url: text }))
  .nullish();

/** What the account still needs before any agent on it can be deployed. */
export const prerequisitesSchema = z.looseObject({
  ready: z.boolean(),
  /** `kyc`, `billing_card` or `billing_auto_charge`. */
  account_items: accountItems,
});

export const readinessSchema = z.looseObject({
  ready: z.boolean(),
  errors: readinessIssues,
  warnings: readinessIssues,
  account_items: accountItems,
});

const spendSchema = z.looseObject({
  runtime_usd: usd,
  ai_usd: usd,
  carrier_usd: usd,
  total_usd: usd,
});

export const guardrailsSchema = z.looseObject({
  /** The agent's own status, such as `live` or `paused`. */
  status: text,
  overall_spend_cap_usd: usd,
  overall_spend_cap_period: text,
  contact_spend_cap_usd: usd,
  /** `spend_cap` when the overall cap caused the pause. */
  pause_reason: text,
  can_resume_spend: z.boolean().nullish(),
  /** False means the totals leave out custom runtime rates. */
  runtime_included: z.boolean().nullish(),
  /** True means some spend may be missing. */
  degraded: z.boolean().nullish(),
  spend: z
    .looseObject({ month: spendSchema.nullish(), total: spendSchema.nullish() })
    .nullish(),
});

const instanceRef = z.looseObject({
  instance_id: id,
  contact_id: text,
  phone_number: text,
});

export const createdInstancesSchema = z.looseObject({
  created: z.array(instanceRef),
  /** Contacts that already had an open instance of this agent. */
  existing: z.array(instanceRef),
});

/**
 * The contract gives no fields for these two. The shapes are what phase 0 and phase 2 live
 * tests recorded on 2026-12-26.
 */
export const instanceSchema = z.looseObject({
  id,
  contact_id: id,
  /** `pending`, `waiting`, `active` and `ended` were seen. Treat any other as open. */
  state: id,
  /** Once ended: goal_reached, opted_out, handed_off, failed, expired, stopped or call_ended. */
  outcome: text,
  ended_at: text,
});

export const instanceListSchema = z.looseObject({
  items: z.array(instanceSchema),
  next_cursor: text,
});

export const instanceEventsSchema = z.looseObject({
  items: z.array(
    z.looseObject({
      /** Such as `agent.decision_made` or `agent.guardrail_refused`. */
      type: id,
      occurred_at: id,
      payload: z.looseObject({
        /** What caused the turn, such as `context_updated` or `message_received`. */
        wake: text,
        /** `to_message` or `to_wait`. */
        decision: text,
        turn_id: text,
        reason: text,
      }),
    }),
  ),
  /** Confirmed integer matching the last event's `id` in L4 (2026-12-26). */
  next_cursor: z.union([z.string(), z.number().transform(String)]).nullish(),
});

export const createdWebhookSchema = z.looseObject({
  id,
  endpoint_url: text,
  /** Shown once. Put it in the vault. */
  signing_secret: text,
  is_active: z.boolean().nullish(),
  is_inheritable: z.boolean().nullish(),
  agent_id: text,
});

/** The contract allows `signing_secret` here too, so never log an entry whole. */
export const webhooksSchema = z.looseObject({
  webhooks: z.array(
    z.looseObject({
      id,
      customer_id: text,
      display_name: text,
      endpoint_url: text,
      is_active: z.boolean().nullish(),
      is_inheritable: z.boolean().nullish(),
      agent_id: text,
      event_types: z.array(z.string()).nullish(),
    }),
  ),
  pagination: paginationSchema.nullish(),
});

/**
 * The contract types MCP server responses loosely as `object`. These fields reflect
 * observed Sent Agents responses and stay open via `looseObject`.
 */
export const mcpServerSchema = z.looseObject({
  id,
  name: text,
  url: text,
  /** connected, needs_sign_in or unreachable, per the description. */
  status: text,
  tools: z.array(z.looseObject({ name: z.string() })).nullish(),
});

/** 202 from POST /v3/messages. */
export const sentTextSchema = z.looseObject({
  /** Always QUEUED. Delivery is reported by webhook. */
  status: text,
  recipients: z.array(z.looseObject({ message_id: text })),
});

export type SenderProfile = z.infer<typeof senderProfileSchema>;
export type CreatedSenderProfile = z.infer<typeof createdSenderProfileSchema>;
export type Campaign = z.infer<typeof campaignSchema>;
export type Agent = z.infer<typeof agentSchema>;
export type AgentConfig = z.infer<typeof agentConfigSchema>;
export type AgentTemplate = z.infer<typeof agentTemplateSchema>;
export type DeletedAgent = z.infer<typeof deletedAgentSchema>;
export type Prerequisites = z.infer<typeof prerequisitesSchema>;
export type Readiness = z.infer<typeof readinessSchema>;
export type Guardrails = z.infer<typeof guardrailsSchema>;
export type CreatedInstances = z.infer<typeof createdInstancesSchema>;
export type Instance = z.infer<typeof instanceSchema>;
export type Channels = z.infer<typeof channelsSchema>;
export type VoiceNumber = z.infer<typeof voiceNumberSchema>;
export type VoiceCall = z.infer<typeof voiceCallSchema>;
export type CreatedWebhook = z.infer<typeof createdWebhookSchema>;
export type McpServer = z.infer<typeof mcpServerSchema>;
