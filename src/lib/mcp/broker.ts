import "server-only";
import { setTimeout as sleep } from "node:timers/promises";
import type { App } from "@/lib/app";
import { propose, type Proposal } from "@/lib/approvals/propose";
import { audit } from "@/lib/audit";
import { checkCalls } from "@/lib/calls";
import { hashArguments, PolicyEngine, v1Policy } from "@/lib/instinct";
import { emitOpsAlert } from "@/lib/ops/alerts";
import { formatTime } from "@/lib/time";
import type { McpConnection } from "./auth";
import { checkOwner } from "./owner-check";
import { ownerOf } from "./principal";
import {
  claimWrite,
  dropWrite,
  finishWrite,
  releaseWrite,
  type ClaimedWrite,
} from "./receipts";
import {
  ToolError,
  type Prepared,
  type Tool,
  type ToolContext,
  type WriteTool,
} from "./registry";

export interface ToolResult {
  text: string;
  isError: boolean;
}

export interface Broker {
  list(): Record<string, unknown>[];
  call(
    connection: McpConnection,
    name: string,
    args: unknown,
  ): Promise<ToolResult>;
}

/**
 * The same words for every refusal, whoever is asking. The agent may be talking to a
 * stranger, so it learns nothing about why.
 */
export const REFUSED =
  "I can't use the owner's tools right now. Say you can't help with that at the moment and to try again in a few minutes.";
const BUSY_POLL_MS = 100;
const TIMED_OUT =
  "This took too long, but it may still finish. Check the result before trying again.";
const FAILED = "Something went wrong on our side. Nothing more is known.";

const failure = (text: string): ToolResult => ({ text, isError: true });
const success = (text: string): ToolResult => ({ text, isError: false });

export function createBroker(app: App): Broker {
  return {
    list: () =>
      [...app.tools.values()].map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        // Sent treats a tool without this as a write.
        annotations: { readOnlyHint: tool.kind === "read" },
      })),

    async call(connection, name, raw) {
      const tool = app.tools.get(name);
      if (!tool) return failure(`There is no tool named ${name.slice(0, 80)}.`);
      const parsed = tool.parse(raw);
      if (!parsed.ok) return failure(`Check the arguments. ${parsed.problem}`);

      const started = performance.now();
      const signal = AbortSignal.timeout(app.limits.toolMs);
      const outcome = await Promise.race([
        run(app, connection, tool, parsed.args, signal),
        new Promise<Outcome>((resolve) =>
          signal.addEventListener("abort", () =>
            resolve({ result: failure(TIMED_OUT), outcome: "timed_out" }),
          ),
        ),
      ]);
      const { result, ...row } = outcome;
      await app.db.tenant(connection.tenantId, (tx) =>
        audit(tx, {
          tenantId: connection.tenantId,
          at: app.now(),
          event: name,
          ms: Math.round(performance.now() - started),
          ...row,
        }),
      );
      return result;
    },
  };
}

interface Outcome {
  result: ToolResult;
  outcome: string;
  reason?: string;
  instanceId?: string;
  actionId?: string;
}

/** Owner check, then any phone call, then policy, then the tool. Every step has to say yes. */
async function run(
  app: App,
  connection: McpConnection,
  tool: Tool,
  args: unknown,
  signal: AbortSignal,
): Promise<Outcome> {
  let instanceId: string | undefined;
  try {
    const owner = await checkOwner(app, connection);
    if (!owner.ok) {
      emitOpsAlert(app, {
        kind: "owner_check_refused",
        tenantId: connection.tenantId,
        tool: tool.name,
        reason: owner.reason,
      });
      return {
        result: failure(REFUSED),
        outcome: "refused",
        reason: owner.reason,
      };
    }
    instanceId = owner.instanceId;
    const call = await checkCalls(
      app,
      connection,
      { instanceId, listed: owner.calls },
      signal,
    );
    if (!call.ok)
      return {
        result: failure("say" in call ? call.say : REFUSED),
        outcome: "refused",
        reason: call.reason,
        instanceId,
      };

    const context: ToolContext = { app, connection, instanceId, signal };
    const prepared = await tool.prepare(context, args);
    const decision = new PolicyEngine(v1Policy(), {
      now: () => app.now(),
    }).evaluate(
      ownerOf(connection),
      {
        capabilities: prepared.capabilities,
        describe: () => prepared.summary,
      },
      args,
    );
    if (decision.outcome === "deny")
      return {
        result: failure("The owner's settings don't allow this."),
        outcome: "denied",
        reason: decision.reason,
        instanceId,
      };

    if (tool.kind === "read") {
      // A read has nothing to approve later, so "ask" can only mean no.
      if (decision.outcome === "ask")
        return {
          result: failure("The owner's settings don't allow this."),
          outcome: "denied",
          reason: decision.reason,
          instanceId,
        };
      const text = await tool.read(context, args);
      return { result: success(text), outcome: "ok", instanceId };
    }

    const argsHash = hashArguments(tool.name, args);
    if (decision.outcome === "ask") {
      const proposal = await propose(app, connection, instanceId, {
        tool,
        args,
        argsHash,
        prepared,
      });
      return {
        result: success(describeProposal(proposal, connection)),
        outcome: "waiting",
        actionId: proposal.actionId,
        instanceId,
      };
    }
    const result = await writeNow(context, tool, args, argsHash, prepared);
    return { result, outcome: "ok", instanceId };
  } catch (error) {
    if (error instanceof ToolError)
      return {
        result: failure(error.message),
        outcome: "failed",
        reason: error.name,
        instanceId,
      };
    return {
      result: failure(FAILED),
      outcome: "failed",
      reason: error instanceof Error ? error.name : "unknown",
      instanceId,
    };
  }
}

async function writeNow(
  context: ToolContext,
  tool: WriteTool,
  args: unknown,
  argsHash: string,
  prepared: Prepared,
): Promise<ToolResult> {
  const { app, connection } = context;
  const { tenantId, owner } = connection;
  const claim = await claimWhenFree(context, {
    tool: tool.name,
    argsHash,
    target: prepared.target,
  });
  const { writeId } = claim;
  if (claim.state === "finished")
    return success(
      `${receipt(claim.result, writeId, claim.canUndo)}\nThis was already done at ${formatTime(claim.at, owner.timeZone)}, so it wasn't done again.`,
    );
  try {
    const written = await tool.write(
      { ...context, writeId, targetVersion: prepared.targetVersion },
      args,
    );
    await app.db.tenant(tenantId, (tx) => finishWrite(tx, writeId, written));
    return success(receipt(written.text, writeId, written.undo !== undefined));
  } catch (error) {
    // Only a ToolError on the first try proves nothing was written. After anything else the
    // receipt stays open, and a repeat of the call finishes this write instead of starting
    // another. An interrupted try may have written before this one was refused.
    const nothingWritten = error instanceof ToolError && !claim.resumed;
    await app.db.tenant(tenantId, (tx) =>
      nothingWritten ? dropWrite(tx, writeId) : releaseWrite(tx, writeId),
    );
    throw error;
  }
}

/** An identical call that is still running decides the answer, so wait for it. */
async function claimWhenFree(
  { app, connection, signal }: ToolContext,
  write: Parameters<typeof claimWrite>[2],
): Promise<Exclude<ClaimedWrite, { state: "busy" }>> {
  for (;;) {
    const claim = await claimWrite(app, connection.tenantId, write);
    if (claim.state !== "busy") return claim;
    // Rejects at the call's time limit, when the caller has already been told to check.
    await sleep(BUSY_POLL_MS, undefined, { signal });
  }
}

function receipt(text: string, writeId: string, canUndo: boolean): string {
  return canUndo
    ? `${text}\nTo undo this, call action_undo with receipt ${writeId}.`
    : text;
}

function describeProposal(
  proposal: Proposal,
  { owner }: McpConnection,
): string {
  const { actionId, status, code, summary, expiresAt } = proposal;
  if (status !== "pending")
    return `The owner already approved this. Call action_status with action ${actionId} for the result.`;
  return [
    "Not done yet. The owner has to approve it.",
    `Tell them exactly what will happen: ${summary}`,
    `Ask them to reply YES ${code} to approve or NO ${code} to cancel, with nothing else in the text. The code works until ${formatTime(expiresAt, owner.timeZone)}.`,
    `After they reply, call action_status with action ${actionId}.`,
  ].join("\n");
}
