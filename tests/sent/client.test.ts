import { readFileSync } from "node:fs";
import { inspect } from "node:util";
import { describe, expect, it, vi } from "vitest";
import {
  SentClient,
  createOrganizationClient,
  createProfileClient,
} from "@/lib/sent/client";
import {
  SentApiError,
  SentNetworkError,
  SentResponseError,
  SentTimeoutError,
} from "@/lib/sent/errors";

const PROFILE = "6f9f2a44-6d0c-4a8e-9a55-0d5a8b1f0001";
const NUMBER = "+12125550100";
const write = { idempotencyKey: "op-1" };

type FetchMock = ReturnType<typeof vi.fn<typeof fetch>>;

function clientWith(fetchMock: FetchMock, timeoutMs?: number) {
  return new SentClient({
    apiKey: "test-key",
    baseUrl: "https://api.sent.dm",
    fetch: fetchMock,
    timeoutMs,
  });
}

function answering(data: unknown, init?: ResponseInit) {
  return vi.fn<typeof fetch>(async () =>
    Response.json({ success: true, data }, init),
  );
}

function sentRequest(fetchMock: FetchMock) {
  expect(fetchMock).toHaveBeenCalledOnce();
  const [url, init] = fetchMock.mock.calls[0]!;
  return {
    url: new URL(String(url)),
    init: init!,
    headers: new Headers(init!.headers),
    body: init!.body === undefined ? undefined : JSON.parse(String(init!.body)),
  };
}

async function failure(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => expect.fail("expected a rejection"),
    (error: unknown) => error,
  );
}

const agent = { id: "a1", status: "draft" };
const server = { id: "s1" };
const voice = { number: NUMBER };
const noItems = { items: [], next_cursor: null };

/** One call per wrapper, checked against the operations extracted from Sent's contract. */
const calls: [string, unknown, (sent: SentClient) => Promise<unknown>][] = [
  [
    "POST /v3/sender-profiles",
    { id: PROFILE, api_key: "once" },
    (s) =>
      s.senderProfiles.create(
        {
          name: "Maya",
          short_name: "INSTINCT",
          compliance: { brand: { inherit: true }, campaign: { inherit: true } },
        },
        write,
      ),
  ],
  [
    "GET /v3/sender-profiles",
    { sender_profiles: [{ id: PROFILE }] },
    (s) => s.senderProfiles.list({ page: 1, page_size: 100 }),
  ],
  [
    "GET /v3/sender-profiles/{id}",
    { id: PROFILE },
    (s) => s.senderProfiles.get(PROFILE),
  ],
  [
    "DELETE /v3/sender-profiles/{id}",
    undefined,
    (s) => s.allowingDeletionOf(PROFILE).senderProfiles.delete(PROFILE),
  ],
  [
    "GET /v3/agents/templates",
    { items: [{ id: "t1", scope: "organization" }] },
    (s) => s.agentTemplates.list(),
  ],
  [
    "POST /v3/agents/templates",
    { id: "t1", scope: "organization" },
    (s) =>
      s.agentTemplates.create(
        { agent_id: "a1", name: "Assistant", description: "Helps." },
        write,
      ),
  ],
  [
    "GET /v3/channels/sms/US/TEN_DLC/campaigns",
    [{ id: "c1", status: "ACTIVE", inherit: false }],
    (s) => s.tenDlc.listCampaigns(),
  ],
  [
    "GET /v3/channels/{channel}/{country}/{type}/numbers",
    { numbers: [] },
    (s) => s.tenDlc.listNumbers({ campaign_id: "c1" }),
  ],
  [
    "GET /v3/channels/{channel}/{country}/compliance",
    { number_types: [] },
    (s) => s.tenDlc.getRules(),
  ],
  ["GET /v3/agents/{id}/draft", { skills: [] }, (s) => s.agents.getDraft("a1")],
  [
    "GET /v3/agents/{id}/versions/{number}",
    { skills: [] },
    (s) => s.agents.getVersion("a1", 3),
  ],
  [
    "POST /v3/messages",
    { status: "QUEUED", recipients: [{ message_id: "m1" }] },
    (s) =>
      s.messages.send(
        {
          to: ["+12125550111"],
          text: "Hi",
          channel: ["sms"],
          channels: { sms: [{ from: [NUMBER] }] },
        },
        write,
      ),
  ],
  [
    "POST /v3/agents",
    agent,
    (s) =>
      s.agents.create(
        {
          name: "Maya",
          basics: { goal: "Help.", mode: "reactive", decisions: "auto" },
          skills: [],
        },
        write,
      ),
  ],
  ["GET /v3/agents", { items: [agent] }, (s) => s.agents.list()],
  [
    "GET /v3/agents/prerequisites",
    { ready: true, account_items: [] },
    (s) => s.agents.getPrerequisites(),
  ],
  ["GET /v3/agents/{id}", agent, (s) => s.agents.get("a1")],
  [
    "DELETE /v3/agents/{id}",
    { id: "a1", deleted: true },
    (s) => s.agents.delete("a1"),
  ],
  [
    "PATCH /v3/agents/{id}/draft",
    {},
    (s) =>
      s.agents.updateDraft(
        "a1",
        {
          basics: {},
          channels: {},
          models: {},
          connected_mcp_servers: [],
          skills: [],
          limits: {},
          label: "v2",
        },
        write,
      ),
  ],
  ["GET /v3/agents/{id}/guardrails", {}, (s) => s.agents.getGuardrails("a1")],
  [
    "PATCH /v3/agents/{id}/guardrails",
    {},
    (s) =>
      s.agents.updateGuardrails(
        "a1",
        {
          overall_spend_cap_usd: 25,
          overall_spend_cap_period: "monthly",
          contact_spend_cap_usd: 25,
        },
        write,
      ),
  ],
  [
    "GET /v3/agents/{id}/readiness",
    { ready: false },
    (s) => s.agents.getReadiness("a1"),
  ],
  [
    "POST /v3/agents/{id}/deploy",
    agent,
    (s) => s.agents.deploy("a1", { label: "v1" }, write),
  ],
  ["POST /v3/agents/{id}/pause", agent, (s) => s.agents.pause("a1", write)],
  ["POST /v3/agents/{id}/resume", agent, (s) => s.agents.resume("a1", write)],
  ["POST /v3/agents/{id}/stop", agent, (s) => s.agents.stop("a1", write)],
  ["GET /v3/agents/{id}/mcp-servers", [], (s) => s.mcpServers.list("a1")],
  [
    "POST /v3/agents/{id}/mcp-servers",
    server,
    (s) =>
      s.mcpServers.register(
        "a1",
        { name: "Broker", url: "https://app.example/api/mcp", api_key: "t" },
        write,
      ),
  ],
  [
    "POST /v3/agents/{id}/mcp-servers/{serverId}/refresh",
    server,
    (s) => s.mcpServers.refresh("a1", "s1", write),
  ],
  [
    "PUT /v3/agents/{id}/mcp-servers/{serverId}/grant",
    {},
    (s) =>
      s.mcpServers.setGrant(
        "a1",
        "s1",
        { tools: ["memory_read"], label: "v1" },
        write,
      ),
  ],
  [
    "DELETE /v3/agents/{id}/mcp-servers/{serverId}",
    {},
    (s) => s.mcpServers.delete("a1", "s1"),
  ],
  [
    "GET /v3/agents/{id}/instances",
    noItems,
    (s) => s.instances.list("a1", { limit: 200 }),
  ],
  [
    "POST /v3/agents/{id}/instances",
    { created: [], existing: [] },
    (s) =>
      s.instances.create(
        "a1",
        {
          idempotency_key: "b1",
          instances: [{ phone_number: NUMBER, context: { name: "Maya" } }],
        },
        write,
      ),
  ],
  [
    "PATCH /v3/agents/{id}/instances/{instanceId}",
    { id: "i1", contact_id: "c1", state: "waiting", ended_at: null },
    (s) => s.instances.update("a1", "i1", { context: {}, wake: true }, write),
  ],
  [
    "DELETE /v3/agents/{id}/instances/{instanceId}",
    undefined,
    (s) => s.instances.end("a1", "i1"),
  ],
  [
    "GET /v3/agents/{id}/instances/{instanceId}",
    { id: "i1", contact_id: "c1", state: "waiting", ended_at: null },
    (s) => s.instances.get("a1", "i1"),
  ],
  [
    "GET /v3/agents/{id}/instances/{instanceId}/events",
    noItems,
    (s) => s.instances.listEvents("a1", "i1", { limit: 500 }),
  ],
  [
    "GET /v3/agents/{id}/decisions",
    [],
    (s) => s.decisions.list("a1", { status: "pending" }),
  ],
  [
    "PATCH /v3/agents/{id}/decisions/{decisionId}",
    {},
    (s) => s.decisions.answer("a1", "d1", { status: "confirmed" }, write),
  ],
  ["GET /v3/channels", {}, (s) => s.channels.list()],
  [
    "POST /v3/channels/voice",
    { ...voice, callback_secret: "whsec_x" },
    (s) => s.channels.addVoiceNumber({ number: NUMBER, agent_id: "a1" }, write),
  ],
  [
    "GET /v3/voice/calls",
    { calls: [{ id: "c1" }], pagination: { has_more: false } },
    (s) => s.voiceCalls.list({ page: 1, page_size: 100 }),
  ],
  [
    "GET /v3/channels/voice/{number}",
    voice,
    (s) => s.channels.getVoiceNumber(NUMBER),
  ],
  [
    "PATCH /v3/channels/voice/{number}",
    voice,
    (s) =>
      s.channels.updateVoiceNumber(
        NUMBER,
        { status: "ACTIVE", agent_id: "a1", sandbox: true },
        write,
      ),
  ],
  ["GET /v3/webhooks", { webhooks: [] }, (s) => s.webhooks.list()],
  ["DELETE /v3/webhooks/{id}", undefined, (s) => s.webhooks.delete("w1")],
  [
    "POST /v3/webhooks",
    { id: "w1", signing_secret: "whsec_x" },
    (s) =>
      s.webhooks.create(
        {
          display_name: "App",
          endpoint_url: "https://app.example/api/webhooks/sent",
          event_types: ["message", "agent"],
          event_filters: { message: ["received"] },
          is_inheritable: true,
        },
        write,
      ),
  ],
];

const contract = JSON.parse(
  readFileSync("tests/sent/contract.json", "utf8"),
) as {
  operations: {
    operation: string;
    idempotencyKey: boolean;
    profileHeader: boolean;
    data: "typed" | "untyped" | "none";
    bodyFields: string[];
  }[];
};

describe("wrappers follow the published contract", () => {
  it("covers every extracted operation once", () => {
    expect(calls.map(([op]) => op).sort()).toEqual(
      contract.operations.map((o) => o.operation).sort(),
    );
  });

  it.each(calls)("%s", async (operation, data, call) => {
    const spec = contract.operations.find((o) => o.operation === operation)!;
    const fetchMock =
      data === undefined
        ? vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }))
        : answering(data);
    const client = clientWith(fetchMock);
    await call(spec.profileHeader ? client.forProfile(PROFILE) : client);

    const { url, init, headers, body } = sentRequest(fetchMock);
    const [method, template] = operation.split(" ");
    const pattern = template!.replace(/\{\w+\}/g, "[^/]+");
    expect(init.method).toBe(method);
    expect(url.pathname).toMatch(new RegExp(`^${pattern}$`));
    expect(url.origin).toBe("https://api.sent.dm");
    expect(init.redirect).toBe("error");
    expect(headers.get("x-api-key")).toBe("test-key");
    expect(headers.get("x-profile-id")).toBe(
      spec.profileHeader ? PROFILE : null,
    );
    expect(headers.get("idempotency-key")).toBe(
      spec.idempotencyKey ? "op-1" : null,
    );
    expect(headers.get("content-type")).toBe(
      body === undefined ? null : "application/json",
    );
    expect(spec.bodyFields).toEqual(
      expect.arrayContaining(Object.keys(body ?? {})),
    );
    expect(data === undefined).toBe(spec.data === "none");
  });
});

describe("requests", () => {
  it("won't accept skills without their text as a backup", async () => {
    const shortened = answering({ skills: [{ id: "s1", name: "calendar" }] });
    expect(
      await failure(clientWith(shortened).agents.getVersion("a1", 1)),
    ).toBeInstanceOf(SentResponseError);
  });

  it("accepts the empty answer Sent gives when it removes an MCP server", async () => {
    const empty = vi.fn<typeof fetch>(
      async () => new Response(null, { status: 204 }),
    );
    await expect(
      clientWith(empty).mcpServers.delete("a1", "s1"),
    ).resolves.toBeUndefined();
  });

  it("encodes the number and query", async () => {
    const number = answering(voice);
    await clientWith(number).channels.getVoiceNumber(NUMBER);
    expect(sentRequest(number).url.pathname).toBe(
      "/v3/channels/voice/%2B12125550100",
    );

    const list = answering(noItems);
    await clientWith(list).instances.list("a1", { cursor: "a b", limit: 5 });
    expect(sentRequest(list).url.search).toBe("?cursor=a+b&limit=5");
  });

  it.each(["", ".", "..", "a/b", "a?x=1", "a%2Fb"])(
    "refuses %j as an ID",
    (id) => {
      const fetchMock = answering(agent);
      expect(() => clientWith(fetchMock).agents.get(id)).toThrow(TypeError);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it.each(["", "has space", "a:b", "x".repeat(256)])(
    "refuses an idempotency key Sent would silently ignore (%#)",
    async (idempotencyKey) => {
      const fetchMock = answering(agent);
      const error = await failure(
        clientWith(fetchMock).agents.pause("a1", { idempotencyKey }),
      );
      expect(error).toBeInstanceOf(TypeError);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("refuses Sender Profile calls from a profile-scoped client", () => {
    const fetchMock = answering({ id: PROFILE });
    expect(() =>
      clientWith(fetchMock).forProfile(PROFILE).senderProfiles.get(PROFILE),
    ).toThrow(/organization client/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("checks instance context before sending", async () => {
    const fetchMock = answering({ created: [], existing: [] });
    const { instances } = clientWith(fetchMock);
    const tooBig = { context: { note: "é".repeat(9000) } };
    expect(
      await failure(instances.update("a1", "i1", tooBig, write)),
    ).toBeInstanceOf(TypeError);
    const reserved = { phone_number: NUMBER, context: { call: {} } } as never;
    expect(
      await failure(instances.create("a1", { instances: [reserved] }, write)),
    ).toBeInstanceOf(TypeError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps the API key out of anything that gets logged", () => {
    const client = clientWith(answering(agent));
    expect(inspect(client, { depth: 9, showHidden: true })).not.toContain(
      "test-key",
    );
    expect(JSON.stringify(client)).not.toContain("test-key");
  });
});

describe("failures", () => {
  function failing(status: number, error: object, headers?: HeadersInit) {
    return vi.fn<typeof fetch>(async () =>
      Response.json(
        { success: false, error, meta: { request_id: "req_1" } },
        { status, headers },
      ),
    );
  }

  it("keeps the code, field errors, request ID and retry delay", async () => {
    const fetchMock = failing(
      429,
      {
        code: "BUSINESS_002",
        message: "Slow down",
        details: { name: ["bad"] },
        doc_url: "https://docs.sent.dm/x",
      },
      { "retry-after": "12" },
    );
    const error = await failure(
      clientWith(fetchMock).agents.pause("a1", write),
    );
    expect(error).toBeInstanceOf(SentApiError);
    expect(error).toMatchObject({
      status: 429,
      code: "BUSINESS_002",
      fieldErrors: { name: ["bad"] },
      docUrl: "https://docs.sent.dm/x",
      requestId: "req_1",
      retryAfterSeconds: 12,
      outcomeUnknown: false,
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each([
    [409, "CONFLICT_001", true],
    [409, "BUSINESS_034", false],
    [500, "INTERNAL_001", true],
    [400, "VALIDATION_001", false],
  ])("a %i %s write has outcomeUnknown %s", async (status, code, unknown) => {
    const error = await failure(
      clientWith(failing(status, { code })).agents.stop("a1", write),
    );
    expect(error).toMatchObject({ outcomeUnknown: unknown });
  });

  it("knows a failed read changed nothing", async () => {
    const error = await failure(clientWith(failing(500, {})).agents.get("a1"));
    expect(error).toMatchObject({ outcomeUnknown: false });
  });

  it("handles an HTML error page", async () => {
    const fetchMock = vi.fn<typeof fetch>(
      async () => new Response("<h1>Bad</h1>", { status: 502 }),
    );
    expect(await failure(clientWith(fetchMock).agents.get("a1"))).toMatchObject(
      { status: 502, code: undefined },
    );
  });

  it("treats success: false in a 200 as an error", async () => {
    expect(
      await failure(clientWith(failing(200, { code: "X" })).agents.get("a1")),
    ).toBeInstanceOf(SentApiError);
  });

  const hangs = () =>
    vi.fn<typeof fetch>(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init!.signal!.addEventListener("abort", () =>
            reject(init!.signal!.reason),
          );
        }),
    );

  it("times out", async () => {
    const error = await failure(
      clientWith(hangs(), 5).agents.pause("a1", write),
    );
    expect(error).toBeInstanceOf(SentTimeoutError);
    expect(error).toMatchObject({ outcomeUnknown: true });
  });

  it("reports a caller's abort separately from a timeout", async () => {
    const controller = new AbortController();
    const pending = failure(
      clientWith(hangs()).agents.pause("a1", {
        ...write,
        signal: controller.signal,
      }),
    );
    controller.abort();
    const error = await pending;
    expect(error).toBeInstanceOf(SentNetworkError);
    expect(error).toMatchObject({ outcomeUnknown: true });
  });

  it("sends nothing if already aborted", async () => {
    const fetchMock = answering(agent);
    const options = { ...write, signal: AbortSignal.abort() };
    expect(
      await failure(clientWith(fetchMock).agents.pause("a1", options)),
    ).toMatchObject({ outcomeUnknown: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("lets the caller recover a once-only key from an unexpected response without logging it", async () => {
    const fetchMock = answering({ profile: PROFILE, api_key: "shown-once" });
    const error = await failure(
      clientWith(fetchMock).senderProfiles.create(
        { name: "Maya", short_name: "INSTINCT" },
        write,
      ),
    );
    if (!(error instanceof SentResponseError))
      return expect.fail("wrong error type");
    expect(error.outcomeUnknown).toBe(true);
    expect(error.getBody()).toMatchObject({ data: { api_key: "shown-once" } });
    expect(inspect(error, { depth: 9, showHidden: true })).not.toContain(
      "shown-once",
    );
    expect(JSON.stringify(error)).not.toContain("shown-once");
  });
});

it("refuses to build a live client while live calls are off", () => {
  expect(() => createOrganizationClient()).toThrow(/SENT_LIVE_CALLS_ENABLED/);
  expect(() => createProfileClient("k")).toThrow(/SENT_LIVE_CALLS_ENABLED/);
});

it("defaults POST /v3/messages to JSON boolean sandbox: true and allows explicit override", async () => {
  const fetchMock = answering({
    status: "QUEUED",
    recipients: [{ message_id: "m1" }],
  });
  const base = {
    to: ["+14155550100"],
    text: "Hi",
    channel: ["sms"] as ["sms"],
    channels: { sms: [{ from: [NUMBER] }] } as { sms: [{ from: string[] }] },
  };
  await clientWith(fetchMock).messages.send(base, write);
  expect(sentRequest(fetchMock).body.sandbox).toBe(true);

  fetchMock.mockClear();
  await clientWith(fetchMock).messages.send({ ...base, sandbox: false }, write);
  expect(sentRequest(fetchMock).body.sandbox).toBe(false);
});
