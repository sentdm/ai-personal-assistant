import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, isNull } from "drizzle-orm";
import type { Database } from "@/lib/db/client";
import { sessions, tenants, users } from "@/lib/db/schema";
import { getAuth, isAuthConfigured } from "./better-auth";

export const SESSION_COOKIE = "instinct_session";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function hashSessionToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export async function createSession(
  db: Database,
  userId: string,
  now: Date,
): Promise<{ token: string; expiresAt: Date }> {
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);
  await db.system((tx) =>
    tx.insert(sessions).values({
      userId,
      tokenHash: hashSessionToken(token),
      expiresAt,
    }),
  );
  return { token, expiresAt };
}

export interface SignedInUser {
  sessionId: string;
  userId: string;
  authUserId?: string;
  email?: string;
  name: string;
  phone: string;
  timeZone: string;
  tenantIds: string[];
}

export interface AuthenticatedWebAccount {
  authUserId?: string;
  email?: string;
  name: string;
  /** Present once the account has linked/created a pilot user row. */
  user?: SignedInUser;
}

export async function resolveSession(
  db: Database,
  rawToken: string | undefined,
  now: Date,
): Promise<SignedInUser | undefined> {
  if (!rawToken) return undefined;
  const tokenHash = hashSessionToken(rawToken);
  return db.system(async (tx) => {
    const [row] = await tx
      .select({
        sessionId: sessions.id,
        userId: users.id,
        authUserId: users.authUserId,
        name: users.name,
        phone: users.phone,
        timeZone: users.timeZone,
      })
      .from(sessions)
      .innerJoin(users, eq(users.id, sessions.userId))
      .where(
        and(
          eq(sessions.tokenHash, tokenHash),
          isNull(sessions.revokedAt),
          gt(sessions.expiresAt, now),
          eq(users.status, "active"),
        ),
      )
      .limit(1);
    if (!row) return undefined;
    const owned = await tx
      .select({ id: tenants.id })
      .from(tenants)
      .where(and(eq(tenants.userId, row.userId), eq(tenants.status, "active")));
    return {
      sessionId: row.sessionId,
      userId: row.userId,
      ...(row.authUserId && { authUserId: row.authUserId }),
      name: row.name,
      phone: row.phone,
      timeZone: row.timeZone,
      tenantIds: owned.map((t) => t.id),
    };
  });
}

function readCookieValue(
  cookieHeader: string | null,
  name: string,
): string | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(";")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) continue;
    if (part.slice(0, eqIdx).trim() === name) {
      const value = part.slice(eqIdx + 1).trim();
      return value ? decodeURIComponent(value) : undefined;
    }
  }
  return undefined;
}

/**
 * Resolves the signed-in caller from either self-hosted Better Auth cookies or a direct
 * `instinct_session` cookie.
 */
export async function resolveWebAccount(
  db: Database,
  headers: Headers,
  now: Date,
): Promise<AuthenticatedWebAccount | undefined> {
  if (isAuthConfigured()) {
    try {
      const ba = await getAuth(db).api.getSession({ headers });
      if (ba?.user) {
        const linked = await db.system(async (tx) => {
          const [row] = await tx
            .select({
              id: users.id,
              name: users.name,
              phone: users.phone,
              timeZone: users.timeZone,
            })
            .from(users)
            .where(
              and(eq(users.authUserId, ba.user.id), eq(users.status, "active")),
            )
            .limit(1);
          if (!row) return undefined;
          const owned = await tx
            .select({ id: tenants.id })
            .from(tenants)
            .where(
              and(eq(tenants.userId, row.id), eq(tenants.status, "active")),
            );
          return {
            sessionId: ba.session.id,
            userId: row.id,
            authUserId: ba.user.id,
            email: ba.user.email,
            name: row.name,
            phone: row.phone,
            timeZone: row.timeZone,
            tenantIds: owned.map((t) => t.id),
          } satisfies SignedInUser;
        });
        return {
          authUserId: ba.user.id,
          email: ba.user.email,
          name: ba.user.name,
          user: linked,
        };
      }
    } catch {
      // Fall through to legacy/programmatic session cookie check.
    }
  }

  const legacy = await resolveSession(
    db,
    readCookieValue(headers.get("cookie"), SESSION_COOKIE),
    now,
  );
  if (!legacy) return undefined;
  return { name: legacy.name, user: legacy };
}

export async function revokeSession(
  db: Database,
  rawToken: string,
  now: Date,
): Promise<void> {
  await db.system((tx) =>
    tx
      .update(sessions)
      .set({ revokedAt: now })
      .where(eq(sessions.tokenHash, hashSessionToken(rawToken))),
  );
}
