import type { Principal, Tier } from "@/lib/instinct";

export function principalOf(
  tier: Tier,
  extra: Partial<Principal> = {},
): Principal {
  if (tier === "owner")
    return { kind: "owner", id: "owner", tier, displayName: "Maya", ...extra };
  if (tier === "stranger") {
    return {
      kind: "stranger",
      id: "stranger:sms:+15555550100",
      tier,
      displayName: "+15555550100",
      ...extra,
    };
  }
  const id = `${tier}-person`;
  return {
    kind: "contact",
    id: `contact:${id}`,
    tier,
    displayName: `${tier} person`,
    contactId: id,
    ...extra,
  };
}
