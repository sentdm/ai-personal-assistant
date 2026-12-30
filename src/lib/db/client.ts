import "server-only";
import { DrizzleQueryError, sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { DatabaseError as PostgresError, Pool } from "pg";
import * as schema from "./schema";

type Schema = typeof schema;
/** A transaction. Which rows it can see depends on how it was opened. */
export type Tx = Parameters<
  Parameters<NodePgDatabase<Schema>["transaction"]>[0]
>[0];

export interface Database {
  /** Underlying Drizzle client (auth/routing tables only; tenant tables return empty without app.tenant_id). */
  readonly drizzle: NodePgDatabase<Schema>;
  /** Routing tables only. Tenant tables look empty here. */
  system<T>(run: (tx: Tx) => Promise<T>): Promise<T>;
  /** Routing tables, plus this one tenant's rows in the tenant tables. */
  tenant<T>(tenantId: string, run: (tx: Tx) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/**
 * A failed query, without its values. Drizzle puts every parameter in its message and Postgres
 * repeats some in `detail`, so logging either one would log phone numbers and message text.
 */
export class QueryError extends Error {
  override readonly name = "QueryError";
  /** Postgres's error code, such as 23505 for a value that is already taken. */
  readonly code: string | undefined;
  readonly constraint: string | undefined;

  constructor(cause: unknown) {
    const seen = cause instanceof PostgresError ? cause : undefined;
    // Class 42 is a wrong statement or a missing permission. Its message names only our own tables.
    const why = seen?.code?.startsWith("42") ? seen.message : seen?.constraint;
    const parts = [seen?.code, why].filter(Boolean);
    super(`Database query failed: ${parts.join(", ") || "no answer"}.`);
    this.code = seen?.code;
    this.constraint = seen?.constraint;
  }
}

function withoutValues(error: unknown): unknown {
  if (error instanceof DrizzleQueryError) return new QueryError(error.cause);
  return error instanceof PostgresError ? new QueryError(error) : error;
}

/** Statements that run longer than this are cancelled, so a tool call can't hang on one. */
const STATEMENT_TIMEOUT_MS = 10_000;

export function createDatabase(url: string): Database {
  const pool = new Pool({
    connectionString: url,
    max: 10,
    connectionTimeoutMillis: 5_000,
    statement_timeout: STATEMENT_TIMEOUT_MS,
    idle_in_transaction_session_timeout: 30_000,
  });
  // A connection can drop at any time, idle or in use. Without a listener on both, that would
  // end the process. A query in progress still fails, so its caller hears about it.
  pool.on("error", () => {});
  pool.on("connect", (client) => client.on("error", () => {}));
  const db = drizzle(pool, { schema });

  let safeRole: Promise<void> | undefined;
  /** Policies don't apply to superusers or BYPASSRLS roles, so refuse to run as one. */
  const checkRole = () =>
    (safeRole ??= db
      .execute<{ unsafe: boolean }>(
        sql`select rolsuper or rolbypassrls as unsafe from pg_roles where rolname = current_user`,
      )
      .then(({ rows }) => {
        if (rows[0]?.unsafe !== false)
          throw new Error(
            "DATABASE_URL must use a role that row-level security applies to, such as instinct_app.",
          );
      })
      .catch((error: unknown) => {
        safeRole = undefined;
        throw error;
      }));

  const open = async <T>(
    tenantId: string,
    run: (tx: Tx) => Promise<T>,
  ): Promise<T> => {
    try {
      await checkRole();
      return await db.transaction(async (tx) => {
        // `true` limits both to this transaction, so a pooled connection never carries them over
        // and Neon's transaction pooler enforces statement_timeout even when it drops startup options.
        await tx.execute(
          sql`select set_config('app.tenant_id', ${tenantId}, true), set_config('statement_timeout', ${String(STATEMENT_TIMEOUT_MS)}, true)`,
        );
        return run(tx);
      });
    } catch (error) {
      throw withoutValues(error);
    }
  };

  return {
    drizzle: db,
    system: (run) => open("", run),
    tenant: (tenantId, run) => {
      if (!tenantId) throw new TypeError("A tenant ID is required.");
      return open(tenantId, run);
    },
    close: () => pool.end(),
  };
}
