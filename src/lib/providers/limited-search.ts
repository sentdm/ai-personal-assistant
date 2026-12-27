import "server-only";
import { and, eq, sql } from "drizzle-orm";
import type { Database } from "@/lib/db/client";
import { providerSpend } from "@/lib/db/schema";
import { ToolError } from "@/lib/mcp/registry";
import {
  SearchRefusedError,
  type PaidSearch,
  type SearchProvider,
} from "./search";

const TIMEOUT_MS = 8_000;
const micros = (usd: number) => Math.ceil(usd * 1_000_000);

/**
 * Puts a time limit and a monthly spending cap on a paid search. The most a search can cost is
 * set aside before it starts, so searches running at once can't pass the cap together. The
 * amounts are in Postgres because the app runs in several processes.
 */
export function limitedSearch(
  paid: PaidSearch,
  options: {
    db: Database;
    monthlyCapUsd: number;
    timeoutMs?: number;
    now?: () => Date;
  },
): SearchProvider {
  const { db, monthlyCapUsd, timeoutMs = TIMEOUT_MS } = options;
  const { now = () => new Date() } = options;
  const setAside = micros(paid.maxCostUsd);
  const cap = micros(monthlyCapUsd);

  async function reserve(month: string): Promise<boolean> {
    if (setAside > cap) return false;
    const spent = await db.system((tx) =>
      tx
        .insert(providerSpend)
        .values({ provider: paid.name, month, micros: setAside })
        .onConflictDoUpdate({
          target: [providerSpend.provider, providerSpend.month],
          set: { micros: sql`${providerSpend.micros} + ${setAside}` },
          setWhere: sql`${providerSpend.micros} + ${setAside} <= ${cap}`,
        })
        .returning({ month: providerSpend.month }),
    );
    return spent.length > 0;
  }

  /** Replace the amount set aside with what the search really cost. */
  async function settle(month: string, costUsd: number): Promise<void> {
    await db.system((tx) =>
      tx
        .update(providerSpend)
        .set({
          micros: sql`${providerSpend.micros} + ${micros(costUsd) - setAside}`,
        })
        .where(
          and(
            eq(providerSpend.provider, paid.name),
            eq(providerSpend.month, month),
          ),
        ),
    );
  }

  return {
    async search(query, outer) {
      const month = now().toISOString().slice(0, 7);
      if (!(await reserve(month)))
        throw new ToolError(
          "Web search has used up this month's budget. It works again next month.",
        );
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = AbortSignal.any([outer, timeout]);
      try {
        const { hits, costUsd } = await Promise.race([
          paid.search(query, signal),
          // In case the service's client ignores the signal.
          new Promise<never>((_, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            }),
          ),
        ]);
        await settle(month, costUsd);
        return hits;
      } catch (error) {
        // After anything unclear the amount stays set aside, because it may have been charged.
        if (error instanceof SearchRefusedError) await settle(month, 0);
        if (timeout.aborted)
          throw new ToolError("The search took too long. Try again.");
        throw error;
      }
    },
  };
}
