import "server-only";
import type { App } from "@/lib/app";
import { readProfileKey } from "@/lib/provisioning/profile-pool";
import type { SentClient } from "@/lib/sent/client";

/** Names the profile by our own reason only, so it is safe to log. */
export class ProfileKeyError extends Error {
  override readonly name = "ProfileKeyError";
}

/**
 * Finds the client for one Sender Profile, with that profile's own key. The row is read each
 * time, so a profile that was deleted stops working at once.
 */
export function profileClients(
  store: Pick<App, "db" | "vault">,
  connect: (apiKey: string) => SentClient,
): App["sentFor"] {
  return async (profileId) => {
    const apiKey = await readProfileKey(store, profileId);
    if (!apiKey)
      throw new ProfileKeyError("No tenant uses this Sender Profile.");
    return connect(apiKey);
  };
}
