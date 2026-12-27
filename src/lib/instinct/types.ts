/**
 * Domain types for policy and approvals.
 *
 * Ported from open-instinct packages/core/src/types.ts at
 * 2e5e71b72622d1262e212da7deb0e785bd95facd (MIT).
 * Inkbox, Maritime, session and channel types were left behind.
 */

export type PrincipalKind = "owner" | "contact" | "agent" | "stranger";

/** Trust tiers, highest first. */
export const TIER_ORDER = [
  "owner",
  "staff",
  "partner",
  "family",
  "friend",
  "contact",
  "stranger",
] as const;
export type Tier = (typeof TIER_ORDER)[number];

export interface Principal {
  kind: PrincipalKind;
  /** Stable id: `owner`, `contact:<contactId>`, `agent:<id>` or `stranger:<channel>:<address>`. */
  id: string;
  tier: Tier;
  displayName: string;
  contactId?: string;
  /** Set when a higher-trust principal acts at a lower tier. Grants do not apply then. */
  cappedFrom?: Tier;
}

export const CAPABILITIES = [
  "converse",
  "owner.relay",
  "owner.profile.public",
  "owner.profile.preferences",
  "owner.location.exact",
  "owner.location.approx",
  "calendar.freebusy",
  "calendar.read",
  "calendar.write",
  "email.read",
  "email.send",
  "contacts.read",
  "plans.propose",
  "plans.commit",
  "purchase",
  "travel.book",
  "computer.use",
  "files.read",
  "files.write",
  "memory.write",
  "network.ask",
  "network.invite",
  "trust.manage",
  "schedule.manage",
  "web.read",
  "apps.use",
  "phone.call",
] as const;
export type Capability = (typeof CAPABILITIES)[number];

export const PERMISSIONS = [
  "yes",
  "ask",
  "limit",
  "no",
  "intro",
  "partial",
] as const;
/** What a tier gets for a capability by default. */
export type Permission = (typeof PERMISSIONS)[number];

export interface Grant {
  id: string;
  /** Principal id the grant applies to, e.g. `contact:sam`. */
  to: string;
  capabilities: Capability[];
  scope?: {
    purpose?: string;
    window?: { from: string; to: string };
    maxUsd?: number;
  };
  expiresAt?: string;
  note?: string;
  createdAt: string;
}

export interface SpendPolicy {
  perActionUsd: number;
  perDayUsd: number;
  askAbove: number;
  neverWithoutAsk: string[];
  allowedMerchants: string[];
  blockedMerchants: string[];
}

export interface Policy {
  version: 1;
  /** Overrides of the default tier table: tier -> capability -> permission. */
  tiers: Partial<Record<Tier, Partial<Record<Capability, Permission>>>>;
  grants: Grant[];
  spend: SpendPolicy;
  strangerLimits: {
    conversationsPerDay: number;
    messagesPerConversation: number;
  };
}

export type PolicyDecision =
  | { outcome: "allow"; reason: string; viaGrant?: string }
  | { outcome: "ask"; reason: string; approvalPrompt: string }
  | { outcome: "deny"; reason: string };

/** What the policy engine needs to know about a tool. */
export interface ToolMeta {
  capabilities: Capability[];
  /** The amount this call would spend, when the arguments say so. */
  amountUsd?: (args: unknown) => number | undefined;
  /** One line describing the call, shown to the person who approves it. */
  describe?: (args: unknown) => string;
}
