import "server-only";
import { createHmac } from "node:crypto";

/** The role that row-level security applies to. `drizzle/0001_roles.sql` creates it. */
export const APP_ROLE = "instinct_app";

/**
 * The same database, reached as the restricted role. Neon's integration gives Vercel only the
 * owner's address, and policies don't apply to the owner. The password comes from the encryption
 * key, so a one-click deploy doesn't need another secret. `dev/vercel-database.ts` sets it.
 */
export function asAppRole(
  { url, ownerUrl }: { url: string; ownerUrl: string },
  encryptionKey: string,
): string {
  if (!URL.canParse(url) || !URL.canParse(ownerUrl)) return url;
  const address = new URL(url);
  // Someone chose another login on purpose, such as the one for the pool commands.
  if (address.username !== new URL(ownerUrl).username) return url;
  address.username = APP_ROLE;
  address.password = createHmac("sha256", encryptionKey)
    .update("password of the database role instinct_app")
    .digest("base64url");
  return address.toString();
}
