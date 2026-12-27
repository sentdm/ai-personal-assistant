import "server-only";
import type { Principal } from "@/lib/instinct";
import type { McpConnection } from "./auth";

/** v1 serves only the owner, and the owner check has passed before policy is asked. */
export function ownerOf(connection: McpConnection): Principal {
  return {
    kind: "owner",
    id: "owner",
    tier: "owner",
    displayName: connection.owner.name,
  };
}
