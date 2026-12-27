import "server-only";
import { and, desc, eq, ilike, or } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "@/lib/db/client";
import { fakeEmails } from "@/lib/db/schema";
import { containing } from "@/lib/db/search";
import type { Email, EmailProvider } from "./email";

const uuid = z.uuid();

function toEmail(row: typeof fakeEmails.$inferSelect): Email {
  const { id, sender, recipients, subject, body, unread, at } = row;
  return { id, from: sender, to: recipients, subject, body, unread, at };
}

/** A mailbox in our own database. Sent email goes nowhere. */
export function fakeEmail(db: Database, tenantId: string): EmailProvider {
  return {
    async search({ query, unreadOnly, limit }) {
      const like = query && containing(query);
      const rows = await db.tenant(tenantId, (tx) =>
        tx
          .select()
          .from(fakeEmails)
          .where(
            and(
              eq(fakeEmails.folder, "inbox"),
              unreadOnly ? eq(fakeEmails.unread, true) : undefined,
              like
                ? or(
                    ilike(fakeEmails.sender, like),
                    ilike(fakeEmails.subject, like),
                    ilike(fakeEmails.body, like),
                  )
                : undefined,
            ),
          )
          .orderBy(desc(fakeEmails.at))
          .limit(limit),
      );
      return rows.map(toEmail);
    },

    async get(id) {
      if (!uuid.safeParse(id).success) return undefined;
      const [row] = await db.tenant(tenantId, (tx) =>
        tx.select().from(fakeEmails).where(eq(fakeEmails.id, id)),
      );
      return row && toEmail(row);
    },

    async send(writeId, { to, subject, body }) {
      await db.tenant(tenantId, (tx) =>
        tx
          .insert(fakeEmails)
          .values({
            tenantId,
            folder: "sent",
            sender: "me",
            recipients: to,
            subject,
            body,
            writeId,
          })
          .onConflictDoNothing({ target: fakeEmails.writeId }),
      );
    },
  };
}
