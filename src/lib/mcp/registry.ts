import "server-only";
import { z } from "zod";
import type { App } from "@/lib/app";
import type { Capability } from "@/lib/instinct";
import type { ProviderName } from "@/lib/providers";
import type { McpConnection } from "./auth";

/** A problem the agent should hear about, such as an unknown ID. Any other error stays private. */
export class ToolError extends Error {
  override readonly name = "ToolError";
}

export interface ToolContext {
  app: App;
  connection: McpConnection;
  /** The owner's conversation the call belongs to. */
  instanceId: string;
  signal: AbortSignal;
}

export interface WriteContext extends ToolContext {
  /** Same on every attempt at one write. Use it as the new row's ID or idempotency key. */
  writeId: string;
  /** What `prepare` saw. The write must fail if the target has changed since. */
  targetVersion?: string;
}

/** What policy needs to know before a call runs. */
export interface Prepared {
  capabilities: Capability[];
  /** One line the owner reads when asked to approve. */
  summary: string;
  /** The existing thing this writes to. Leave it out when the write creates something. */
  target?: string;
  targetVersion?: string;
}

export interface Written {
  text: string;
  /** Data `undo` needs. Leave it out when the write can't be undone. */
  undo?: Record<string, unknown>;
}

interface Spec<I extends z.ZodObject> {
  name: string;
  /** The agent reads this to decide when to call the tool. */
  description: string;
  /** The outside service it works through. Without that service the tool isn't offered. */
  needs?: ProviderName;
  input: I;
  prepare(
    context: ToolContext,
    args: z.output<I>,
  ): Prepared | Promise<Prepared>;
}

interface ReadSpec<I extends z.ZodObject> extends Spec<I> {
  read(context: ToolContext, args: z.output<I>): Promise<string>;
}

interface WriteSpec<I extends z.ZodObject> extends Spec<I> {
  /** May run twice with one `writeId`, and must change things only once. */
  write(context: WriteContext, args: z.output<I>): Promise<Written>;
  undo?: Undo;
}

export interface Undo {
  capabilities: Capability[];
  /** `data` is what the write returned as `undo`. */
  run(context: WriteContext, data: Record<string, unknown>): Promise<string>;
}

interface ToolBase {
  name: string;
  description: string;
  needs?: ProviderName;
  inputSchema: Record<string, unknown>;
  parse(
    raw: unknown,
  ): { ok: true; args: unknown } | { ok: false; problem: string };
  prepare(context: ToolContext, args: unknown): Promise<Prepared>;
}

export interface ReadTool extends ToolBase {
  kind: "read";
  read(context: ToolContext, args: unknown): Promise<string>;
}

export interface WriteTool extends ToolBase {
  kind: "write";
  write(context: WriteContext, args: unknown): Promise<Written>;
  undo?: Undo;
}

export type Tool = ReadTool | WriteTool;

function base<I extends z.ZodObject>(spec: Spec<I>): ToolBase {
  const inputSchema = z.toJSONSchema(spec.input, { io: "input" });
  delete inputSchema.$schema;
  return {
    name: spec.name,
    description: spec.description,
    needs: spec.needs,
    inputSchema,
    parse(raw) {
      const parsed = spec.input.safeParse(raw ?? {});
      if (parsed.success) return { ok: true, args: parsed.data };
      const problems = parsed.error.issues.map(
        (i) => `${i.path.join(".") || "arguments"}: ${i.message}`,
      );
      return { ok: false, problem: problems.join("; ") };
    },
    // Callers only pass what `parse` returned, so the casts here are safe.
    prepare: async (context, args) =>
      spec.prepare(context, args as z.output<I>),
  };
}

/** Looks something up. Sent is told it is read-only. */
export function readTool<I extends z.ZodObject>(spec: ReadSpec<I>): ReadTool {
  return {
    ...base(spec),
    kind: "read",
    read: (context, args) => spec.read(context, args as z.output<I>),
  };
}

/** Changes something. The broker handles approval, repeats and receipts. */
export function writeTool<I extends z.ZodObject>(
  spec: WriteSpec<I>,
): WriteTool {
  return {
    ...base(spec),
    kind: "write",
    write: (context, args) => spec.write(context, args as z.output<I>),
    undo: spec.undo,
  };
}
