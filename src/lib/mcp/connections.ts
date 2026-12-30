import "server-only";
import { and, eq, type SQL } from "drizzle-orm";
import type { Database } from "@/lib/db/client";
import { agents, tenants, users } from "@/lib/db/schema";
import type { McpConnection, ResolveMcpConnection } from "./auth";

async function findActive(
  db: Database,
  match: SQL,
): Promise<McpConnection | undefined> {
  const [row] = await db.system((tx) =>
    tx
      .select({ agent: agents, tenant: tenants, user: users })
      .from(agents)
      .innerJoin(tenants, eq(tenants.id, agents.tenantId))
      .innerJoin(users, eq(users.id, tenants.userId))
      .where(
        and(
          match,
          eq(agents.status, "active"),
          eq(tenants.status, "active"),
          eq(users.status, "active"),
        ),
      )
      .limit(1),
  );
  return (
    row && {
      connectionId: row.agent.id,
      tenantId: row.tenant.id,
      userId: row.user.id,
      workspaceId: row.tenant.workspaceId,
      accountId: row.agent.sentAccountId,
      agentId: row.agent.sentAgentId,
      ownerContactId: row.agent.ownerContactId,
      ownerInstanceId: row.agent.ownerInstanceId,
      owner: { name: row.user.name, timeZone: row.user.timeZone },
    }
  );
}

/** Reads the database on every call, so a revoked member's next call fails. */
export function connectionByToken(db: Database): ResolveMcpConnection {
  return (tokenHash) => findActive(db, eq(agents.tokenHash, tokenHash));
}

/** For background work, which must recheck access when it runs. */
export function connectionById(
  db: Database,
  connectionId: string,
): Promise<McpConnection | undefined> {
  return findActive(db, eq(agents.id, connectionId));
}

/** The agent's Sender Profile, even if its owner's access has ended. */
export async function accountOfAgent(
  db: Database,
  connectionId: string,
): Promise<string | undefined> {
  const [row] = await db.system((tx) =>
    tx
      .select({ accountId: agents.sentAccountId })
      .from(agents)
      .where(eq(agents.id, connectionId)),
  );
  return row?.accountId;
}
