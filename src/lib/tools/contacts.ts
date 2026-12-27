import "server-only";
import { asc, eq, ilike, or, sql } from "drizzle-orm";
import { z } from "zod";
import { contacts } from "@/lib/db/schema";
import { containing } from "@/lib/db/search";
import { readTool, writeTool } from "@/lib/mcp/registry";

const LIMIT = 10;
const phone = z
  .string()
  .regex(/^\+[1-9]\d{7,14}$/, "must be like +12125550100");

function describe(c: typeof contacts.$inferSelect): string {
  const details = [c.phone, c.email, c.notes].filter(Boolean).join(", ");
  return details ? `${c.name}: ${details}` : c.name;
}

export const contactsSearch = readTool({
  name: "contacts_search",
  description:
    "Find people the owner knows, by any part of their name, email or notes. Leave query out to list everyone.",
  input: z.strictObject({ query: z.string().trim().max(100).optional() }),
  prepare: () => ({
    capabilities: ["contacts.read"],
    summary: "Search contacts.",
  }),
  async read({ app, connection }, { query }) {
    const like = containing(query ?? "");
    const rows = await app.db.tenant(connection.tenantId, (tx) =>
      tx
        .select()
        .from(contacts)
        .where(
          query
            ? or(
                ilike(contacts.name, like),
                ilike(contacts.email, like),
                ilike(contacts.notes, like),
              )
            : undefined,
        )
        .orderBy(asc(contacts.name))
        .limit(LIMIT),
    );
    if (rows.length === 0) return "Nobody saved matches.";
    return rows.map((c) => `- ${describe(c)}`).join("\n");
  },
});

export const contactsUpsert = writeTool({
  name: "contacts_upsert",
  description:
    "Save a person the owner knows, or change what is saved. The name decides which person. Send only the details to add or change.",
  input: z.strictObject({
    name: z.string().trim().min(1).max(100),
    phone: phone.optional(),
    email: z.email().max(200).optional(),
    notes: z.string().trim().max(1000).optional(),
  }),
  async prepare({ app, connection }, { name }) {
    const [existing] = await app.db.tenant(connection.tenantId, (tx) =>
      tx
        .select({ id: contacts.id })
        .from(contacts)
        .where(sql`lower(${contacts.name}) = lower(${name})`),
    );
    return {
      capabilities: ["memory.write"],
      summary: `Save ${name} as a contact.`,
      target: existing?.id,
    };
  },
  async write({ app, connection, writeId }, { name, ...details }) {
    const { tenantId } = connection;
    const now = app.now();
    return app.db.tenant(tenantId, async (tx) => {
      const [before] = await tx
        .select()
        .from(contacts)
        .where(sql`lower(${contacts.name}) = lower(${name})`)
        .for("update");
      if (!before) {
        const [added] = await tx
          .insert(contacts)
          .values({ id: writeId, tenantId, name, ...details, updatedAt: now })
          .returning();
        return { text: `Saved ${describe(added!)}.`, undo: { id: writeId } };
      }
      const [after] = await tx
        .update(contacts)
        .set({ ...details, updatedAt: now })
        .where(eq(contacts.id, before.id))
        .returning();
      const { id, phone, email, notes } = before;
      const text = `Saved ${describe(after!)}.`;
      // Finishing an interrupted write finds its own work already there. If it added the
      // person, undo removes them. If it changed them, the old details are lost.
      if (id === writeId) return { text, undo: { id } };
      if (describe(before) === describe(after!)) return { text };
      return { text, undo: { id, before: { phone, email, notes } } };
    });
  },
  undo: {
    capabilities: ["memory.write"],
    async run({ app, connection }, data) {
      const id = String(data.id);
      const before = data.before as
        | { phone: string | null; email: string | null; notes: string | null }
        | undefined;
      await app.db.tenant(connection.tenantId, (tx) =>
        before
          ? tx.update(contacts).set(before).where(eq(contacts.id, id))
          : tx.delete(contacts).where(eq(contacts.id, id)),
      );
      return "Put back the way it was.";
    },
  },
});
