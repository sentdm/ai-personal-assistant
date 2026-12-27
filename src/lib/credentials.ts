import "server-only";
import { and, eq } from "drizzle-orm";
import type { Database } from "@/lib/db/client";
import { credentials } from "@/lib/db/schema";
import type { Vault } from "@/lib/vault";

type Provider = (typeof credentials.$inferSelect)["provider"];
interface Store {
  db: Database;
  vault: Vault;
}

/** Binds a refresh token to its tenant and service, so a copied row can't be read. */
const boundTo = (tenantId: string, provider: Provider) =>
  `credential:${provider}:${tenantId}`;

/** Replaces what was there. */
export async function saveCredential(
  { db, vault }: Store,
  tenantId: string,
  credential: { provider: Provider; refreshToken: string; scope: string },
): Promise<void> {
  const { provider, refreshToken, scope } = credential;
  const secret = vault.encrypt(refreshToken, boundTo(tenantId, provider));
  await db.tenant(tenantId, (tx) =>
    tx
      .insert(credentials)
      .values({ tenantId, provider, secret, scope })
      .onConflictDoUpdate({
        target: [credentials.tenantId, credentials.provider],
        set: { secret, scope, updatedAt: new Date() },
      }),
  );
}

export async function readCredential(
  { db, vault }: Store,
  tenantId: string,
  provider: Provider,
): Promise<string | undefined> {
  const [row] = await db.tenant(tenantId, (tx) =>
    tx
      .select({ secret: credentials.secret })
      .from(credentials)
      .where(
        and(
          eq(credentials.tenantId, tenantId),
          eq(credentials.provider, provider),
        ),
      ),
  );
  return row && vault.decrypt(row.secret, boundTo(tenantId, provider));
}
