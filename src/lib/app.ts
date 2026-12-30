import "server-only";
import type { ComposioRuntime } from "@/lib/composio/integrations";
import type { Database } from "@/lib/db/client";
import type { Tool } from "@/lib/mcp/registry";
import type { OpsAlert } from "@/lib/ops/alerts";
import type { Providers } from "@/lib/providers";
import type { SentClient } from "@/lib/sent/client";
import type { Vault } from "@/lib/vault";

/** Everything the broker and the worker need from outside. Tests pass their own. */
export interface App {
  db: Database;
  /**
   * Acts as one tenant's Sender Profile, with that profile's own key. Pass the `accountId` of
   * their connection. Rejects for a profile no tenant uses.
   */
  sentFor(profileId: string): Promise<SentClient>;
  /** The organization's agent template that new agents start from. */
  agentTemplateId?: string;
  vault: Vault;
  providers: Providers;
  /** Optional server-side Composio OAuth & execution runtime (Google Calendar + send-only Gmail). */
  composio?: ComposioRuntime;
  /** Optional hook for structured privacy-safe ops alerts (used by tests and custom sinks). */
  onAlert?: (alert: OpsAlert) => void;
  tools: ReadonlyMap<string, Tool>;
  now(): Date;
  limits: Limits;
}

export interface Limits {
  /** The whole tool call. Sent gives up at about 20 seconds. */
  toolMs: number;
  /** Asking Sent who is connected. A slow answer counts as a refusal. */
  ownerCheckMs: number;
  /** How long action_status waits for an approval to arrive and run. */
  statusMs: number;
  /** How long web_fetch waits for the owner's text to arrive with the address in it. */
  addressMs: number;
}

export const DEFAULT_LIMITS: Limits = {
  toolMs: 15_000,
  ownerCheckMs: 3_000,
  statusMs: 8_000,
  addressMs: 2_000,
};
