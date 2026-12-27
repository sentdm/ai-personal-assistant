import "server-only";
import { and, asc, eq, gt, lt } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "@/lib/db/client";
import { fakeEvents } from "@/lib/db/schema";
import { ToolError } from "@/lib/mcp/registry";
import type { CalendarEvent, CalendarProvider } from "./calendar";

const uuid = z.uuid();

function toEvent(row: typeof fakeEvents.$inferSelect): CalendarEvent {
  const { id, title, startsAt, endsAt, location, guests, cancelled } = row;
  const version = String(row.version);
  return {
    ...{ id, title, startsAt, endsAt, location, guests, cancelled, version },
    ...{ busy: true, editable: true },
  };
}

/** A calendar in our own database. Invites go nowhere. Never used with the real Sent. */
export function fakeCalendar(db: Database, tenantId: string): CalendarProvider {
  return {
    async list(from, to) {
      const rows = await db.tenant(tenantId, (tx) =>
        tx
          .select()
          .from(fakeEvents)
          .where(
            and(
              lt(fakeEvents.startsAt, to),
              gt(fakeEvents.endsAt, from),
              eq(fakeEvents.cancelled, false),
            ),
          )
          .orderBy(asc(fakeEvents.startsAt)),
      );
      return rows.map(toEvent);
    },

    async get(id) {
      if (!uuid.safeParse(id).success) return undefined;
      const [row] = await db.tenant(tenantId, (tx) =>
        tx.select().from(fakeEvents).where(eq(fakeEvents.id, id)),
      );
      return row && toEvent(row);
    },

    async create(writeId, event) {
      const [row] = await db.tenant(tenantId, async (tx) => {
        await tx
          .insert(fakeEvents)
          .values({ id: writeId, tenantId, ...event })
          .onConflictDoNothing();
        return tx.select().from(fakeEvents).where(eq(fakeEvents.id, writeId));
      });
      return toEvent(row!);
    },

    update: (writeId, id, version, changes) =>
      db.tenant(tenantId, async (tx) => {
        const [row] = await tx
          .select()
          .from(fakeEvents)
          .where(eq(fakeEvents.id, id))
          .for("update");
        if (!row) throw new ToolError("That event is gone.");
        if (row.appliedWrites.includes(writeId)) return toEvent(row);
        if (String(row.version) !== version)
          throw new ToolError(
            "That event changed in the meantime. Look at it again first.",
          );
        const [after] = await tx
          .update(fakeEvents)
          .set({
            ...changes,
            version: row.version + 1,
            appliedWrites: [...row.appliedWrites, writeId],
          })
          .where(eq(fakeEvents.id, id))
          .returning();
        return toEvent(after!);
      }),
  };
}
