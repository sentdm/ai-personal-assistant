import "server-only";
import { desc, inArray } from "drizzle-orm";
import type { App } from "@/lib/app";
import type { Tx } from "@/lib/db/client";
import { memories, wakes } from "@/lib/db/schema";
import { enqueue } from "@/lib/jobs/queue";
import type { McpConnection } from "@/lib/mcp/auth";
import { isRefusal } from "@/lib/sent/errors";
import type { InstanceContext } from "@/lib/sent/types";

/** Sent allows 16 KB. Leave some room, since we don't know exactly how it counts. */
const CONTEXT_BYTES = 14_000;
/** The agent can search for whatever is left out. */
const MEMORY_BYTES = 6_000;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/**
 * What the agent is told about its owner. An update replaces the whole object, so every
 * update must come from here or parts would go missing.
 */
export async function renderContext(
  app: App,
  connection: McpConnection,
): Promise<InstanceContext> {
  const { rows, job } = await app.db.tenant(connection.tenantId, async (tx) => {
    const rows = await tx
      .select({ text: memories.text, notedOn: memories.notedOn })
      .from(memories)
      .orderBy(desc(memories.createdAt))
      .limit(50);
    // The job whose turn is about to start or may still be running. There is only ever one.
    const [job] = await tx
      .select({ id: wakes.id, instruction: wakes.instruction })
      .from(wakes)
      .where(inArray(wakes.status, ["sending", "woken"]))
      .limit(1);
    return { rows, job };
  });
  const recent_memory: string[] = [];
  const context = {
    owner_name: connection.owner.name,
    time_zone: connection.owner.timeZone,
    recent_memory,
    ...(job && { job }),
  };
  // The job comes first. Memory gets what is left, up to its own limit.
  let room = Math.min(MEMORY_BYTES, CONTEXT_BYTES - bytes(context));
  for (const { text, notedOn } of rows) {
    const line = notedOn ? `${notedOn}: ${text}` : text;
    room -= bytes(line) + 1;
    if (room < 0) break;
    recent_memory.push(line);
  }
  return context;
}

/**
 * After a memory changes, send the agent its new context. Otherwise something the owner asked
 * us to forget would stay in front of the agent. `key` is the change's own ID.
 */
export function queueContextRefresh(
  tx: Tx,
  connection: Pick<McpConnection, "connectionId" | "tenantId">,
  key: string,
  now: Date,
): Promise<void> {
  const { connectionId, tenantId } = connection;
  return enqueue(tx, {
    kind: "refresh_context",
    tenantId,
    payload: { connectionId, key },
    runAt: now,
    dedupeKey: `context:${key}`,
  });
}

export async function refreshContext(
  app: App,
  connection: McpConnection,
  key: string,
): Promise<void> {
  const { accountId, agentId, ownerInstanceId } = connection;
  if (!ownerInstanceId) return;
  const sent = await app.sentFor(accountId);
  try {
    await sent.instances.update(
      agentId,
      ownerInstanceId,
      { context: await renderContext(app, connection) },
      // A new key each time. A retry should send the context as it is by then.
      { idempotencyKey: `context-${key}-${crypto.randomUUID()}` },
    );
  } catch (error) {
    // The conversation is gone, so there is no context left to correct.
    if (!isRefusal(error)) throw error;
  }
}
