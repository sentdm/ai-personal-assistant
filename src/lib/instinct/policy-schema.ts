import { z } from "zod";
import { defaultPolicy, defaultSpendPolicy } from "./policy";
import { CAPABILITIES, PERMISSIONS, TIER_ORDER, type Policy } from "./types";

const capability = z.enum(CAPABILITIES);
const usd = z.number().finite().nonnegative();
const names = z.array(z.string());
/** A day (2026-10-06) or a full ISO timestamp. An unparseable date must not leave a grant open. */
const date = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);

const grantSchema = z.strictObject({
  id: z.string().min(1),
  to: z.string().min(1),
  capabilities: z.array(capability).min(1),
  scope: z
    .strictObject({
      purpose: z.string().optional(),
      window: z.strictObject({ from: date, to: date }).optional(),
      maxUsd: usd.optional(),
    })
    .optional(),
  expiresAt: z.iso.datetime({ offset: true }).optional(),
  note: z.string().optional(),
  createdAt: z.iso.datetime({ offset: true }),
});

export const policySchema = z.strictObject({
  version: z.literal(1),
  tiers: z
    .partialRecord(
      z.enum(TIER_ORDER),
      z.partialRecord(capability, z.enum(PERMISSIONS)),
    )
    .default(() => ({})),
  grants: z.array(grantSchema).default(() => []),
  spend: z
    .strictObject({
      perActionUsd: usd.default(() => defaultSpendPolicy().perActionUsd),
      perDayUsd: usd.default(() => defaultSpendPolicy().perDayUsd),
      askAbove: usd.default(() => defaultSpendPolicy().askAbove),
      neverWithoutAsk: names.default(
        () => defaultSpendPolicy().neverWithoutAsk,
      ),
      allowedMerchants: names.default(() => []),
      blockedMerchants: names.default(() => []),
    })
    .default(() => defaultSpendPolicy()),
  strangerLimits: z
    .strictObject({
      conversationsPerDay: z.number().int().nonnegative(),
      messagesPerConversation: z.number().int().nonnegative(),
    })
    .default(() => defaultPolicy().strangerLimits),
});

/**
 * Read a stored policy. Missing sections get defaults. Anything malformed throws, because
 * upstream's silent fallback could replace a strict policy with a looser one.
 */
export function parsePolicy(raw: unknown): Policy {
  return policySchema.parse(raw);
}
