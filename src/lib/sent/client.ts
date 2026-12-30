import "server-only";
import { z } from "zod";
import { getEnv, isLoopback, requireEnv, EnvError } from "@/lib/env";
import {
  addedVoiceNumberSchema,
  agentConfigSchema,
  agentListSchema,
  agentSchema,
  agentTemplateSchema,
  agentTemplatesSchema,
  campaignsSchema,
  channelsSchema,
  createdInstancesSchema,
  createdSenderProfileSchema,
  createdWebhookSchema,
  deletedAgentSchema,
  guardrailsSchema,
  instanceEventsSchema,
  instanceListSchema,
  instanceSchema,
  marketNumbersSchema,
  marketRulesSchema,
  mcpServerSchema,
  prerequisitesSchema,
  readinessSchema,
  senderProfileSchema,
  senderProfilesSchema,
  sentTextSchema,
  voiceCallsSchema,
  voiceNumberSchema,
  webhooksSchema,
} from "./schemas";
import {
  SentTransport,
  pathId,
  type RequestOptions,
  type SentTransportOptions,
  type WriteOptions,
} from "./transport";
import type {
  AddVoiceNumberRequest,
  AgentDefinition,
  AnswerDecisionRequest,
  CreateAgentRequest,
  CreateAgentTemplateRequest,
  CreateInstancesRequest,
  CreateSenderProfileRequest,
  CreateWebhookRequest,
  CursorQuery,
  GrantToolsRequest,
  ListCallsQuery,
  ListDecisionsQuery,
  ListInstancesQuery,
  PageQuery,
  RegisterMcpServerRequest,
  SendTextRequest,
  UpdateGuardrailsRequest,
  UpdateInstanceRequest,
  UpdateVoiceNumberRequest,
} from "./types";

const MAX_CONTEXT_BYTES = 16 * 1024;
const TEN_DLC = "/v3/channels/sms/US/TEN_DLC";

/**
 * The contract gives no fields for these responses, so callers get `unknown` and must check
 * what they use. Replace with a real schema once phase 0 has recorded the shape.
 */
const untyped = z.unknown();

function checkContext(context: object | undefined): void {
  if (!context) return;
  if ("call" in context)
    throw new TypeError("Sent reserves the `call` key in instance context.");
  if (Buffer.byteLength(JSON.stringify(context), "utf8") > MAX_CONTEXT_BYTES) {
    throw new TypeError("Instance context is limited to 16 KB.");
  }
}

/**
 * Typed wrappers for the Sent v3 REST API.
 *
 * Every POST, PUT and PATCH needs an idempotency key. The contract doesn't offer one on
 * DELETE. Nothing is retried automatically.
 */
export class SentClient {
  readonly #transport: SentTransport;

  constructor(options: SentTransportOptions | SentTransport) {
    this.#transport =
      options instanceof SentTransport ? options : new SentTransport(options);
  }

  /** Act as one Sender Profile, using an organization key. */
  forProfile(profileId: string): SentClient {
    return new SentClient(this.#transport.withProfile(profileId));
  }

  /**
   * For the script that retires profiles: a client that may delete this one. Every other client
   * refuses, because deleting a profile gives up its number.
   */
  allowingDeletionOf(profileId: string): SentClient {
    return new SentClient(this.#organization().withDeletable(profileId));
  }

  /** Needs an organization key. Sent answers 400 here if x-profile-id is present. */
  readonly senderProfiles = {
    /** Newest first. */
    list: (query: PageQuery = {}, options?: RequestOptions) =>
      this.#organization().request(senderProfilesSchema, {
        ...options,
        method: "GET",
        path: "/v3/sender-profiles",
        query: { ...query },
      }),

    create: (body: CreateSenderProfileRequest, options: WriteOptions) =>
      this.#organization().request(createdSenderProfileSchema, {
        ...options,
        method: "POST",
        path: "/v3/sender-profiles",
        body,
      }),

    get: (profileId: string, options?: RequestOptions) =>
      this.#organization().request(senderProfileSchema, {
        ...options,
        method: "GET",
        path: `/v3/sender-profiles/${pathId(profileId)}`,
      }),

    /**
     * Works only on `allowingDeletionOf(profileId)`. Always live: older hosts ignore `sandbox`
     * here and delete for real, so it isn't offered. Sent answers 204 even if it failed to
     * release the number.
     */
    delete: (profileId: string, options?: RequestOptions) =>
      this.#organization().requestNoContent({
        ...options,
        method: "DELETE",
        path: `/v3/sender-profiles/${pathId(profileId)}`,
      }),
  };

  /** Saved agent definitions, not message templates. */
  readonly agentTemplates = {
    /** The caller's own, and for a Sender Profile its organization's too. Newest first. */
    list: (options?: RequestOptions) =>
      this.#transport.request(agentTemplatesSchema, {
        ...options,
        method: "GET",
        path: "/v3/agents/templates",
      }),

    /** With an organization key, every Sender Profile can use the result. */
    create: (body: CreateAgentTemplateRequest, options: WriteOptions) =>
      this.#transport.request(agentTemplateSchema, {
        ...options,
        method: "POST",
        path: "/v3/agents/templates",
        body,
      }),
  };

  /** The US 10DLC market, as the calling account holds it. */
  readonly tenDlc = {
    /** Oldest first. Sent answers 404 to an account with no US 10DLC. */
    listCampaigns: (options?: RequestOptions) =>
      this.#transport.request(campaignsSchema, {
        ...options,
        method: "GET",
        path: `${TEN_DLC}/campaigns`,
      }),

    listNumbers: (
      query: { campaign_id?: string } = {},
      options?: RequestOptions,
    ) =>
      this.#transport.request(marketNumbersSchema, {
        ...options,
        method: "GET",
        path: `${TEN_DLC}/numbers`,
        query: { ...query },
      }),

    /** Fees for every sender type in the US. */
    getRules: (options?: RequestOptions) =>
      this.#transport.request(marketRulesSchema, {
        ...options,
        method: "GET",
        path: "/v3/channels/sms/US/compliance",
      }),
  };

  readonly agents = {
    /** Only the calling account's own agents, not those of an organization's profiles. */
    list: (options?: RequestOptions) =>
      this.#transport.request(agentListSchema, {
        ...options,
        method: "GET",
        path: "/v3/agents",
      }),

    /** What the account still needs before it can deploy an agent. */
    getPrerequisites: (options?: RequestOptions) =>
      this.#transport.request(prerequisitesSchema, {
        ...options,
        method: "GET",
        path: "/v3/agents/prerequisites",
      }),

    /** Creates a draft from explicit JSON, or from a template with that JSON over it. */
    create: (body: CreateAgentRequest, options: WriteOptions) =>
      this.#transport.request(agentSchema, {
        ...options,
        method: "POST",
        path: "/v3/agents",
        body,
      }),

    /** Skills come without their text here. */
    get: (agentId: string, options?: RequestOptions) =>
      this.#transport.request(agentSchema, {
        ...options,
        method: "GET",
        path: agentPath(agentId),
      }),

    /** The draft with the whole text of its skills. */
    getDraft: (agentId: string, options?: RequestOptions) =>
      this.#transport.request(agentConfigSchema, {
        ...options,
        method: "GET",
        path: agentPath(agentId, "/draft"),
      }),

    /** One deployed version with the whole text of its skills. Use this one for backups. */
    getVersion: (agentId: string, version: number, options?: RequestOptions) =>
      this.#transport.request(agentConfigSchema, {
        ...options,
        method: "GET",
        path: agentPath(agentId, `/versions/${pathId(String(version))}`),
      }),

    /** Lists replace their previous contents. The response shape is untyped. */
    updateDraft: (
      agentId: string,
      body: AgentDefinition,
      options: WriteOptions,
    ) =>
      this.#transport.request(untyped, {
        ...options,
        method: "PATCH",
        path: agentPath(agentId, "/draft"),
        body,
      }),

    getGuardrails: (agentId: string, options?: RequestOptions) =>
      this.#transport.request(guardrailsSchema, {
        ...options,
        method: "GET",
        path: agentPath(agentId, "/guardrails"),
      }),

    /** Takes effect at once, without a deploy. */
    updateGuardrails: (
      agentId: string,
      body: UpdateGuardrailsRequest,
      options: WriteOptions,
    ) =>
      this.#transport.request(guardrailsSchema, {
        ...options,
        method: "PATCH",
        path: agentPath(agentId, "/guardrails"),
        body,
      }),

    getReadiness: (agentId: string, options?: RequestOptions) =>
      this.#transport.request(readinessSchema, {
        ...options,
        method: "GET",
        path: agentPath(agentId, "/readiness"),
      }),

    /** Makes the draft live. From then on the agent can reach real people. */
    deploy: (
      agentId: string,
      body: { label?: string },
      options: WriteOptions,
    ) =>
      this.#transport.request(agentSchema, {
        ...options,
        method: "POST",
        path: agentPath(agentId, "/deploy"),
        body,
      }),

    /** Holds new turns. Sent queues replies for up to 24 hours. */
    pause: (agentId: string, options: WriteOptions) =>
      this.#transport.request(agentSchema, {
        ...options,
        method: "POST",
        path: agentPath(agentId, "/pause"),
      }),

    /** Back to the version it had. Sent answers 409 CONFLICT_023 while it is at its spend cap. */
    resume: (agentId: string, options: WriteOptions) =>
      this.#transport.request(agentSchema, {
        ...options,
        method: "POST",
        path: agentPath(agentId, "/resume"),
      }),

    /** Final. A stopped agent can't be resumed. */
    stop: (agentId: string, options: WriteOptions) =>
      this.#transport.request(agentSchema, {
        ...options,
        method: "POST",
        path: agentPath(agentId, "/stop"),
      }),

    /** Stop a live agent and unbind its voice number first, or Sent answers 409. */
    delete: (agentId: string, options?: RequestOptions) =>
      this.#transport.request(deletedAgentSchema, {
        ...options,
        method: "DELETE",
        path: agentPath(agentId),
      }),
  };

  readonly mcpServers = {
    /** Use this to find a server again after an unclear failure. The response is untyped. */
    list: (agentId: string, options?: RequestOptions) =>
      this.#transport.request(untyped, {
        ...options,
        method: "GET",
        path: agentPath(agentId, "/mcp-servers"),
      }),

    register: (
      agentId: string,
      body: RegisterMcpServerRequest,
      options: WriteOptions,
    ) =>
      this.#transport.request(mcpServerSchema, {
        ...options,
        method: "POST",
        path: agentPath(agentId, "/mcp-servers"),
        body,
      }),

    refresh: (agentId: string, serverId: string, options: WriteOptions) =>
      this.#transport.request(mcpServerSchema, {
        ...options,
        method: "POST",
        path: agentPath(agentId, `/mcp-servers/${pathId(serverId)}/refresh`),
      }),

    /** On a live or paused agent this takes effect at once. The response is untyped. */
    setGrant: (
      agentId: string,
      serverId: string,
      body: GrantToolsRequest,
      options: WriteOptions,
    ) =>
      this.#transport.request(untyped, {
        ...options,
        method: "PUT",
        path: agentPath(agentId, `/mcp-servers/${pathId(serverId)}/grant`),
        body,
      }),

    /**
     * Disconnects at once and destroys the stored credential. The contract promises `data`, but
     * the real answer leaves it out, so this doesn't look for any.
     */
    delete: (agentId: string, serverId: string, options?: RequestOptions) =>
      this.#transport.requestNoContent({
        ...options,
        method: "DELETE",
        path: agentPath(agentId, `/mcp-servers/${pathId(serverId)}`),
      }),
  };

  readonly instances = {
    /** On a live proactive agent this can message the contact straight away. */
    create: async (
      agentId: string,
      body: CreateInstancesRequest,
      options: WriteOptions,
    ) => {
      body.instances.forEach((instance) => checkContext(instance.context));
      return this.#transport.request(createdInstancesSchema, {
        ...options,
        method: "POST",
        path: agentPath(agentId, "/instances"),
        body,
      });
    },

    /**
     * Strangers are found in this list, so the schema is strict: a missing contact or
     * state is an error, not a blank. Follow `next_cursor` to see every instance.
     */
    list: (
      agentId: string,
      query: ListInstancesQuery = {},
      options?: RequestOptions,
    ) =>
      this.#transport.request(instanceListSchema, {
        ...options,
        method: "GET",
        path: agentPath(agentId, "/instances"),
        query: { ...query },
      }),

    /** State, outcome, turns and context. The owner check depends on it, so it is strict. */
    get: (agentId: string, instanceId: string, options?: RequestOptions) =>
      this.#transport.request(instanceSchema, {
        ...options,
        method: "GET",
        path: agentPath(agentId, `/instances/${pathId(instanceId)}`),
      }),

    /** Decisions, tool calls, refusals and outcome, append only. */
    listEvents: (
      agentId: string,
      instanceId: string,
      query: CursorQuery = {},
      options?: RequestOptions,
    ) =>
      this.#transport.request(instanceEventsSchema, {
        ...options,
        method: "GET",
        path: agentPath(agentId, `/instances/${pathId(instanceId)}/events`),
        query: { ...query },
      }),

    /**
     * Replaces the whole context. Returns the updated instance even when it has ended (HTTP
     * 200 with `state: "ended"` and no wake, verified in L3 on 2026-12-26).
     */
    update: async (
      agentId: string,
      instanceId: string,
      body: UpdateInstanceRequest,
      options: WriteOptions,
    ) => {
      checkContext(body.context);
      return this.#transport.request(instanceSchema, {
        ...options,
        method: "PATCH",
        path: agentPath(agentId, `/instances/${pathId(instanceId)}`),
        body,
      });
    },

    end: (agentId: string, instanceId: string, options?: RequestOptions) =>
      this.#transport.requestNoContent({
        ...options,
        method: "DELETE",
        path: agentPath(agentId, `/instances/${pathId(instanceId)}`),
      }),
  };

  readonly decisions = {
    /** Newest first. The response is untyped. */
    list: (
      agentId: string,
      query: ListDecisionsQuery = {},
      options?: RequestOptions,
    ) =>
      this.#transport.request(untyped, {
        ...options,
        method: "GET",
        path: agentPath(agentId, "/decisions"),
        query: { ...query },
      }),

    /** The turn resumes once every decision it waits on is answered. */
    answer: (
      agentId: string,
      decisionId: string,
      body: AnswerDecisionRequest,
      options: WriteOptions,
    ) =>
      this.#transport.request(untyped, {
        ...options,
        method: "PATCH",
        path: agentPath(agentId, `/decisions/${pathId(decisionId)}`),
        body,
      }),
  };

  readonly channels = {
    list: (options?: RequestOptions) =>
      this.#transport.request(channelsSchema, {
        ...options,
        method: "GET",
        path: "/v3/channels",
      }),

    /** `number` is E.164, such as +12125550100. */
    getVoiceNumber: (number: string, options?: RequestOptions) =>
      this.#transport.request(voiceNumberSchema, {
        ...options,
        method: "GET",
        path: `/v3/channels/voice/${pathId(number)}`,
      }),

    /** Turns calls on for a number the account already holds. */
    addVoiceNumber: (body: AddVoiceNumberRequest, options: WriteOptions) =>
      this.#transport.request(addedVoiceNumberSchema, {
        ...options,
        method: "POST",
        path: "/v3/channels/voice",
        body,
      }),

    updateVoiceNumber: (
      number: string,
      body: UpdateVoiceNumberRequest,
      options: WriteOptions,
    ) =>
      this.#transport.request(voiceNumberSchema, {
        ...options,
        method: "PATCH",
        path: `/v3/channels/voice/${pathId(number)}`,
        body,
      }),
  };

  readonly voiceCalls = {
    /** Phone calls to and from the profile's numbers, most recent first. */
    list: (query: ListCallsQuery, options?: RequestOptions) =>
      this.#transport.request(voiceCallsSchema, {
        ...options,
        method: "GET",
        path: "/v3/voice/calls",
        query: { ...query },
      }),
  };

  readonly webhooks = {
    list: (query: PageQuery = {}, options?: RequestOptions) =>
      this.#transport.request(webhooksSchema, {
        ...options,
        method: "GET",
        path: "/v3/webhooks",
        query: { ...query },
      }),

    create: (body: CreateWebhookRequest, options: WriteOptions) =>
      this.#transport.request(createdWebhookSchema, {
        ...options,
        method: "POST",
        path: "/v3/webhooks",
        body,
      }),

    delete: (webhookId: string, options?: RequestOptions) =>
      this.#transport.requestNoContent({
        ...options,
        method: "DELETE",
        path: `/v3/webhooks/${pathId(webhookId)}`,
      }),
  };

  readonly messages = {
    /**
     * Texts from the numbers in `channels.sms`. A 202 means accepted, not delivered.
     * Defaults JSON boolean `sandbox` from `SENT_SANDBOX_MODE` (`true` by default) when omitted.
     * Note: `DELETE /v3/webhooks/{id}`, `DELETE /v3/sender-profiles/{id}`, and
     * `POST /v3/channels/whatsapp` ignore sandbox mode and always execute live.
     */
    send: (body: SendTextRequest, options: WriteOptions) =>
      this.#transport.request(sentTextSchema, {
        ...options,
        method: "POST",
        path: "/v3/messages",
        body: {
          sandbox: getEnv().SENT_SANDBOX_MODE,
          ...body,
        },
      }),
  };

  #organization(): SentTransport {
    if (this.#transport.profileId) {
      throw new TypeError(
        "Sender Profile calls need the organization client, not forProfile().",
      );
    }
    return this.#transport;
  }
}

function agentPath(agentId: string, suffix = ""): string {
  return `/v3/agents/${pathId(agentId)}${suffix}`;
}

/** The live switch exists because Sent Agents has no sandbox. A local stub doesn't need it. */
function allowedBaseUrl(): string {
  const env = getEnv();
  if (!isLoopback(env.SENT_API_BASE_URL) && !env.SENT_LIVE_CALLS_ENABLED) {
    throw new EnvError(
      "Live Sent calls are off. Set SENT_LIVE_CALLS_ENABLED=true to allow them.",
    );
  }
  return env.SENT_API_BASE_URL;
}

type ClientOptions = Pick<SentTransportOptions, "fetch" | "timeoutMs">;

/** For the operator's scripts. The server uses each profile's own key and never holds this one. */
export function createOrganizationClient(
  options: ClientOptions = {},
): SentClient {
  return new SentClient({
    ...options,
    baseUrl: allowedBaseUrl(),
    apiKey: requireEnv("SENT_ORG_API_KEY"),
  });
}

/**
 * Makes clients that can each reach only one profile. Throws here, and not at the first call, if
 * live calls are off.
 */
export function profileClientFactory(
  options: ClientOptions = {},
): (apiKey: string) => SentClient {
  const baseUrl = allowedBaseUrl();
  return (apiKey) => new SentClient({ ...options, baseUrl, apiKey });
}

/** A client that can reach only one profile. */
export function createProfileClient(
  apiKey: string,
  options: ClientOptions = {},
): SentClient {
  return profileClientFactory(options)(apiKey);
}
