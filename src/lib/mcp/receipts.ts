import "server-only";
import { and, desc, eq, gt, isNull, ne, sql } from "drizzle-orm";
import type { App } from "@/lib/app";
import type { Tx } from "@/lib/db/client";
import { receipts } from "@/lib/db/schema";
import type { Written } from "./registry";

/** Sent gives a tool call no ID of its own, so a repeat is recognized by what it asks for. */
export const REPEAT_WINDOW_MS = 10 * 60 * 1000;

export function repeatCutoff(now: Date): Date {
  return new Date(now.getTime() - REPEAT_WINDOW_MS);
}

/** Held until the transaction ends, so two identical calls can't both look like the first. */
export async function lockWrites(tx: Tx, tenantId: string): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${tenantId}, 0))`,
  );
}

/** A call that outlives its time limit may still be writing for a little longer. */
const LEASE_MARGIN_MS = 5_000;

export type ClaimedWrite =
  /** Do the write. `resumed` means an earlier call may already have done it. */
  | { state: "claimed"; writeId: string; resumed: boolean }
  /** Another call is doing this exact write right now. */
  | { state: "busy" }
  | {
      state: "finished";
      writeId: string;
      result: string;
      at: Date;
      canUndo: boolean;
    };

/**
 * Save the intent to write before writing. A repeat of the last write to the same thing gets
 * that write's ID back: finished, it returns the first answer; interrupted, it is completed.
 */
export async function claimWrite(
  app: App,
  tenantId: string,
  write: { tool: string; argsHash: string; target?: string },
): Promise<ClaimedWrite> {
  const now = app.now();
  const leaseUntil = new Date(
    now.getTime() + app.limits.toolMs + LEASE_MARGIN_MS,
  );
  return app.db.tenant(tenantId, async (tx) => {
    await lockWrites(tx, tenantId);
    const [match] = await tx
      .select()
      .from(receipts)
      .where(
        and(
          eq(receipts.tool, write.tool),
          eq(receipts.argsHash, write.argsHash),
          gt(receipts.createdAt, repeatCutoff(now)),
          isNull(receipts.undoneAt),
        ),
      )
      .orderBy(desc(receipts.seq))
      .limit(1);
    if (match && !(await writtenSince(tx, match))) {
      if (match.result !== null)
        return {
          state: "finished",
          writeId: match.id,
          result: match.result,
          at: match.createdAt,
          canUndo: match.undo !== null,
        };
      if (match.leaseUntil && match.leaseUntil > now) return { state: "busy" };
      await tx
        .update(receipts)
        .set({ leaseUntil })
        .where(eq(receipts.id, match.id));
      return { state: "claimed", writeId: match.id, resumed: true };
    }
    const id = crypto.randomUUID();
    await tx.insert(receipts).values({
      id,
      tenantId,
      tool: write.tool,
      argsHash: write.argsHash,
      target: write.target ?? id,
      leaseUntil,
      createdAt: now,
    });
    return { state: "claimed", writeId: id, resumed: false };
  });
}

/** Whether anything wrote to the same thing after this receipt. */
export async function writtenSince(
  tx: Tx,
  { target, seq }: Pick<typeof receipts.$inferSelect, "target" | "seq">,
  /** Leave out writes that were undone, and the undoing itself. */
  options: { standing?: boolean } = {},
): Promise<boolean> {
  const later = await tx
    .select({ id: receipts.id })
    .from(receipts)
    .where(
      and(
        eq(receipts.target, target),
        gt(receipts.seq, seq),
        options.standing
          ? and(isNull(receipts.undoneAt), ne(receipts.tool, "action_undo"))
          : undefined,
      ),
    )
    .limit(1);
  return later.length > 0;
}

export async function finishWrite(
  tx: Tx,
  writeId: string,
  written: Written,
): Promise<void> {
  await tx
    .update(receipts)
    .set({ result: written.text, undo: written.undo ?? null, leaseUntil: null })
    // The first answer stands, because its undo knows how things were before.
    .where(and(eq(receipts.id, writeId), isNull(receipts.result)));
}

/** Nothing was written, so the same call may be tried again from scratch. */
export async function dropWrite(tx: Tx, writeId: string): Promise<void> {
  await tx
    .delete(receipts)
    .where(and(eq(receipts.id, writeId), isNull(receipts.result)));
}

/** It is unclear whether anything was written. Let a repeat finish it without waiting. */
export async function releaseWrite(tx: Tx, writeId: string): Promise<void> {
  await tx
    .update(receipts)
    .set({ leaseUntil: null })
    .where(eq(receipts.id, writeId));
}
