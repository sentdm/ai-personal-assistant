import "server-only";
import { desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { queueContextRefresh } from "@/lib/context";
import { memories } from "@/lib/db/schema";
import { readTool, ToolError, writeTool } from "@/lib/mcp/registry";
import { localDay } from "@/lib/time";

const LIMIT = 20;

export const memorySave = writeTool({
  name: "memory_save",
  description:
    "Remember something for the owner. Use kind fact for lasting facts and preferences, and journal for what happened or was decided today. Write one or two full sentences.",
  input: z.strictObject({
    text: z.string().trim().min(1).max(2000),
    kind: z.enum(["fact", "journal"]).default("fact"),
  }),
  prepare: () => ({
    capabilities: ["memory.write"],
    summary: "Save a memory.",
  }),
  async write({ app, connection, writeId }, { text, kind }) {
    const { tenantId, owner } = connection;
    const now = app.now();
    await app.db.tenant(tenantId, async (tx) => {
      await tx
        .insert(memories)
        .values({
          id: writeId,
          tenantId,
          kind,
          text,
          notedOn: kind === "journal" ? localDay(now, owner.timeZone) : null,
          createdAt: now,
        })
        .onConflictDoNothing();
      await queueContextRefresh(tx, connection, writeId, now);
    });
    return { text: "Saved.", undo: { id: writeId } };
  },
  undo: {
    capabilities: ["memory.write"],
    async run({ app, connection, writeId }, { id }) {
      await app.db.tenant(connection.tenantId, async (tx) => {
        await tx.delete(memories).where(eq(memories.id, String(id)));
        await queueContextRefresh(tx, connection, writeId, app.now());
      });
      return "That memory is gone.";
    },
  },
});

export const memorySearch = readTool({
  name: "memory_search",
  description:
    "Search what the owner asked you to remember. Leave query out for the newest entries.",
  input: z.strictObject({ query: z.string().trim().max(300).optional() }),
  // Upstream has no separate capability for reading memory.
  prepare: () => ({
    capabilities: ["memory.write"],
    summary: "Search memory.",
  }),
  async read({ app, connection }, { query }) {
    const rows = await app.db.tenant(connection.tenantId, (tx) => {
      const all = tx.select().from(memories).$dynamic();
      if (!query) return all.orderBy(desc(memories.createdAt)).limit(LIMIT);
      // Any shared word counts and the best match comes first. Requiring every word would
      // make "what food does she like" miss "She likes ramen".
      const words = sql`replace(plainto_tsquery('english', ${query})::text, '&', '|')::tsquery`;
      const document = sql`to_tsvector('english', ${memories.text})`;
      return all
        .where(sql`${document} @@ ${words}`)
        .orderBy(
          desc(sql`ts_rank(${document}, ${words})`),
          desc(memories.createdAt),
        )
        .limit(LIMIT);
    });
    if (rows.length === 0) return "Nothing saved matches.";
    return rows
      .map(
        (m) => `- ${m.notedOn ? `${m.notedOn}: ` : ""}${m.text} (id ${m.id})`,
      )
      .join("\n");
  },
});

export const memoryForget = writeTool({
  name: "memory_forget",
  description:
    "Delete one saved memory for good. Find its id with memory_search first. This can't be undone.",
  input: z.strictObject({ id: z.uuid() }),
  prepare: (_context, { id }) => ({
    capabilities: ["memory.write"],
    summary: "Delete a memory.",
    target: id,
  }),
  async write({ app, connection, writeId }, { id }) {
    const gone = await app.db.tenant(connection.tenantId, async (tx) => {
      const rows = await tx
        .delete(memories)
        .where(eq(memories.id, id))
        .returning({ id: memories.id });
      if (rows.length > 0)
        await queueContextRefresh(tx, connection, writeId, app.now());
      return rows;
    });
    if (gone.length === 0)
      throw new ToolError("There is no memory with that id.");
    return { text: "Forgotten for good." };
  },
});
