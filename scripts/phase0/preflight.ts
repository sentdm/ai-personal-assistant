/**
 * Phase 0 preflight. Reads account state and changes nothing: any request other than a GET
 * is refused before it leaves this process.
 *
 * Run with `npm run phase0:preflight`. The full result goes to scripts/phase0/results/,
 * which Git ignores.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getEnv, requireEnv } from "@/lib/env";
import {
  createOrganizationClient,
  createProfileClient,
  type SentClient,
} from "@/lib/sent/client";
import { SentApiError } from "@/lib/sent/errors";
import type { Channels, SenderProfile } from "@/lib/sent/schemas";
import { RESULTS, redact, tail } from "./lib";

const requests: object[] = [];

/** Sent locks authentication after repeated failures, so a refused key is used only once. */
const refusedKeys = new Set<string>();

const readOnlyFetch: typeof fetch = async (input, init) => {
  if (init?.method !== "GET") throw new Error("Preflight only sends GET.");
  const key = new Headers(init.headers).get("x-api-key") ?? "";
  if (refusedKeys.has(key)) throw new Error("Skipped: Sent refused this key.");
  const started = performance.now();
  const response = await fetch(input, init);
  if (response.status === 401 || response.status === 429) refusedKeys.add(key);
  requests.push({
    path: new URL(String(input)).pathname,
    scoped: new Headers(init.headers).has("x-profile-id"),
    status: response.status,
    ms: Math.round(performance.now() - started),
    request_id: response.headers.get("x-request-id"),
    profile_echo: response.headers.get("x-profile-id"),
  });
  return response;
};

type Outcome<T> =
  { ok: true; data: T } | { ok: false; status?: number; error: string };

/** One refused read is a finding, so record it and carry on. */
async function attempt<T>(read: Promise<T>): Promise<Outcome<T>> {
  try {
    return { ok: true, data: await read };
  } catch (error) {
    if (error instanceof SentApiError) {
      return { ok: false, status: error.status, error: error.message };
    }
    const { cause } = error as { cause?: unknown };
    return { ok: false, error: String(cause ?? error) };
  }
}

async function allProfiles(client: SentClient): Promise<SenderProfile[]> {
  const found: SenderProfile[] = [];
  for (let page = 1; ; page++) {
    const result = await client.senderProfiles.list({ page, page_size: 100 });
    found.push(...result.sender_profiles);
    if (!result.pagination?.has_more) return found;
  }
}

function findNumber(channels: Channels | null | undefined, number: string) {
  const sms = (channels?.sms ?? []).flatMap((market) =>
    (market.numbers ?? [])
      .filter((n) => n.sender_value === number)
      .map((n) => ({
        market: `${market.country}/${market.number_type}`,
        market_status: market.status,
        sender_id: n.sender_id,
        status: n.status,
        has_campaign: Boolean(n.campaign_id),
      })),
  );
  const voice = (channels?.voice ?? [])
    .filter((v) => v.number === number)
    .map((v) => ({
      sender_id: v.sender_id,
      status: v.status,
      routes_to: v.routes_to,
      agent_id: v.agent_id,
    }));
  return { sms, voice };
}

function installed(command: string, ...args: string[]): string | null {
  const run = spawnSync(command, args, { encoding: "utf8" });
  return run.status === 0 ? run.stdout.trim().split("\n")[0]! : null;
}

async function main() {
  const profileId = requireEnv("SENT_PROFILE_ID");
  const numbers = getEnv().PHASE0_SENDER_NUMBERS ?? [];
  const protectedAgentIds = new Set(getEnv().SENT_PROTECTED_AGENT_IDS ?? []);
  const options = { fetch: readOnlyFetch };
  const organization = createOrganizationClient(options);
  const scopes: [string, SentClient][] = [
    ["org key", organization],
    ["org key + x-profile-id", organization.forProfile(profileId)],
    [
      "profile key",
      createProfileClient(requireEnv("SENT_DM_API_KEY"), options),
    ],
  ];

  const byScope: Record<string, unknown> = {};
  let sharesProtectedProfile = false;
  for (const [name, client] of scopes) {
    const channels = await attempt(client.channels.list());
    const agents = await attempt(client.agents.list());
    const webhooks = await attempt(client.webhooks.list({ page_size: 100 }));
    const agentItems = agents.ok ? agents.data.items : [];
    sharesProtectedProfile ||= agentItems.some((a) =>
      protectedAgentIds.has(a.id),
    );
    const usersOf = (senderIds: (string | null | undefined)[]) =>
      agentItems
        .filter((a) =>
          a.channels?.sender_ids?.some((s) => senderIds.includes(s)),
        )
        .map((a) => a.name);
    byScope[name] = {
      prerequisites: await attempt(client.agents.getPrerequisites()),
      channels: channels.ok
        ? {
            ok: true,
            is_test_profile: channels.data.customer_id === profileId,
            sms_markets: channels.data.sms?.length ?? 0,
            voice_numbers: channels.data.voice?.length ?? 0,
            requested: Object.fromEntries(
              numbers.map((n) => {
                const found = findNumber(channels.data, n);
                const senders = [...found.sms, ...found.voice];
                return [
                  tail(n),
                  {
                    ...found,
                    used_by: usersOf(senders.map((s) => s.sender_id)),
                  },
                ];
              }),
            ),
          }
        : channels,
      agents: agents.ok
        ? {
            ok: true,
            count: agents.data.items.length,
            items: agents.data.items.map((a) => ({
              id: a.id,
              name: a.name,
              status: a.status,
              version: a.version,
              sender_ids: a.channels?.sender_ids,
            })),
          }
        : agents,
      webhooks: webhooks.ok
        ? {
            ok: true,
            items: webhooks.data.webhooks.map((w) => ({
              id: w.id,
              display_name: w.display_name,
              host: w.endpoint_url && new URL(w.endpoint_url).host,
              is_active: w.is_active,
              is_inheritable: w.is_inheritable,
              agent_id: w.agent_id,
              event_types: w.event_types,
            })),
          }
        : webhooks,
    };
  }

  const listed = await attempt(allProfiles(organization));
  const profiles = listed.ok
    ? {
        ok: true,
        count: listed.data.length,
        test_profile: listed.data
          .filter((p) => p.id === profileId)
          .map((p) => ({
            name: p.name,
            short_name: p.short_name,
            billing: p.billing,
          })),
        number_owners: Object.fromEntries(
          numbers.map((number) => [
            tail(number),
            listed.data
              .map((p) => ({
                profile: p.name,
                id: p.id,
                is_test_profile: p.id === profileId,
                ...findNumber(p.channels, number),
              }))
              .filter((p) => p.sms.length + p.voice.length > 0),
          ]),
        ),
      }
    : listed;

  const report = redact({
    ran_at: new Date().toISOString(),
    test_profile_hosts_protected_agent: sharesProtectedProfile,
    scopes: byScope,
    profiles,
    tunnels: {
      cloudflared: installed("cloudflared", "--version"),
      ngrok: installed("ngrok", "version"),
    },
    requests,
  });

  mkdirSync(RESULTS, { recursive: true });
  const file = join(RESULTS, `preflight-${Date.now()}.json`);
  writeFileSync(file, JSON.stringify(report, null, 2), { mode: 0o600 });
  console.log(JSON.stringify(report, null, 2));
  console.log(`\nSaved to ${file}`);
  if (sharesProtectedProfile) {
    console.error(
      "STOP: the test profile hosts the protected agent. See AGENTS.md.",
    );
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Preflight failed.");
  process.exitCode = 1;
});
