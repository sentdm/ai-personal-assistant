import "server-only";
import { setTimeout as sleep } from "node:timers/promises";
import { and, desc, eq, isNull, ne, or } from "drizzle-orm";
import { z } from "zod";
import { CALL_ACTION } from "@/lib/calls";
import { actions, approvals, receipts } from "@/lib/db/schema";
import { writtenSince } from "@/lib/mcp/receipts";
import {
  readTool,
  ToolError,
  writeTool,
  type ToolContext,
} from "@/lib/mcp/registry";

const POLL_MS = 200;

async function findAction({ app, connection }: ToolContext, id?: string) {
  const [row] = await app.db.tenant(connection.tenantId, (tx) =>
    tx
      .select({ action: actions, approval: approvals, receipt: receipts })
      .from(actions)
      .innerJoin(approvals, eq(approvals.id, actions.id))
      .leftJoin(receipts, eq(receipts.id, actions.id))
      .where(
        id
          ? eq(actions.id, id)
          : // A phone call that is over is of no interest to anyone.
            or(ne(actions.tool, CALL_ACTION), ne(actions.status, "done")),
      )
      .orderBy(desc(actions.createdAt))
      .limit(1),
  );
  return row;
}

type Found = NonNullable<Awaited<ReturnType<typeof findAction>>>;

/** Undefined while the owner or the worker still has something to do. */
function ending({ action, approval, receipt }: Found, now: Date) {
  if (action.tool === CALL_ACTION && action.status === "approved")
    return "The owner confirmed the phone call, so the tools work until it ends.";
  switch (action.status) {
    case "done":
      return receipt?.undo
        ? `Done. ${action.result}\nTo undo this, call action_undo with receipt ${action.id}.`
        : `Done. ${action.result}`;
    case "failed":
      return action.result ?? "It did not happen.";
    case "denied":
      return "The owner said no, so nothing happened.";
    case "pending":
      return approval.expiresAt <= now
        ? "Nobody approved it in time, so nothing happened. Call the tool again for a new code if the owner still wants it."
        : undefined;
    default:
      return undefined;
  }
}

export const actionStatus = readTool({
  name: "action_status",
  description:
    "Find out what happened to an action that needed the owner's approval. Call it right after they reply. It waits a few seconds for the result. Leave action_id out for the newest one.",
  input: z.strictObject({ action_id: z.uuid().optional() }),
  // Shows only what the owner was already asked to approve.
  prepare: () => ({
    capabilities: ["owner.relay"],
    summary: "Check an action.",
  }),
  async read(context, { action_id }) {
    const { app, connection, signal } = context;
    const deadline = performance.now() + app.limits.statusMs;
    let id = action_id;
    for (;;) {
      const found = await findAction(context, id);
      if (!found) throw new ToolError("There is no such action.");
      // Keep to the one found first, in case another is proposed while waiting.
      id = found.action.id;
      const text = ending(found, app.now());
      if (text) {
        await app.db.tenant(connection.tenantId, (tx) =>
          tx
            .update(actions)
            .set({ reportedAt: app.now() })
            .where(
              and(eq(actions.id, found.action.id), isNull(actions.reportedAt)),
            ),
        );
        return text;
      }
      // The owner's YES reaches the agent and our webhook at about the same time.
      if (performance.now() >= deadline || signal.aborted)
        return found.action.status === "pending"
          ? `Not approved yet. The owner has to reply YES ${found.approval.code} with nothing else in the text. A plain yes, or a yes with a change or a question, doesn't count.`
          : "Approved and still running. You will be woken with the result, so tell the owner it is on its way.";
      await sleep(POLL_MS);
    }
  },
});

export const actionUndo = writeTool({
  name: "action_undo",
  description:
    "Undo a change you made earlier, using the receipt id its result gave. Only some changes can be undone.",
  input: z.strictObject({ receipt_id: z.uuid() }),
  async prepare(context, { receipt_id }) {
    const { receipt, undo } = await undoable(context, receipt_id);
    return {
      capabilities: undo.capabilities,
      summary: `Undo: ${receipt.result}`,
      target: receipt.target,
    };
  },
  async write(context, { receipt_id }) {
    const { app, connection } = context;
    const { receipt, undo } = await undoable(context, receipt_id);
    const text = await undo.run(
      context,
      receipt.undo as Record<string, unknown>,
    );
    await app.db.tenant(connection.tenantId, (tx) =>
      tx
        .update(receipts)
        .set({ undoneAt: app.now() })
        .where(eq(receipts.id, receipt_id)),
    );
    return { text };
  },
});

async function undoable({ app, connection }: ToolContext, id: string) {
  return app.db.tenant(connection.tenantId, async (tx) => {
    const [receipt] = await tx
      .select()
      .from(receipts)
      .where(eq(receipts.id, id));
    if (!receipt?.result) throw new ToolError("There is no receipt like that.");
    if (receipt.undoneAt) throw new ToolError("That was already undone.");
    const tool = app.tools.get(receipt.tool);
    const undo = tool?.kind === "write" ? tool.undo : undefined;
    if (!receipt.undo || !undo) throw new ToolError("That can't be undone.");
    if (await writtenSince(tx, receipt, { standing: true }))
      throw new ToolError(
        "Something newer changed the same thing. Undo that one first.",
      );
    return { receipt, undo };
  });
}
