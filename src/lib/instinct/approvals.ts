/**
 * Owner approvals. When policy says "ask", the broker stores the exact action and shows the
 * owner a short code. Replying "YES A7K3" approves it.
 *
 * Adapted from open-instinct packages/core/src/approvals.ts at
 * 2e5e71b72622d1262e212da7deb0e785bd95facd (MIT). Changes:
 * - Storage is an async, tenant-scoped repository instead of a file-backed StateDir.
 * - A reply must name the code. Upstream sometimes accepts a bare "yes".
 * - A reply naming two pending codes, or mixing yes and no words, approves nothing.
 * - A yes that says or asks anything more approves nothing. "Ok forget A7K3" is not a yes.
 * - Money and access approvals can't be settled by text. They need a signed-in page.
 */
import { createHash, randomInt } from "node:crypto";
import type { Capability } from "./types";

export const DEFAULT_APPROVAL_TTL_MS = 2 * 60 * 60 * 1000;
/** No 0/O, 1/I or L: people type these on phones. */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 4;
const MAX_CODE_ATTEMPTS = 20;

const YES_PHRASES = ["go ahead", "do it", "book it"];
const YES_WORDS = new Set([
  ...["yes", "y", "yep", "yeah", "yea", "ok", "okay", "sure", "go"],
  ...["approve", "approved", "confirm", "confirmed"],
]);
const NO_WORDS = new Set([
  ...["no", "n", "nope", "nah", "don't", "dont", "cancel", "stop"],
  ...["deny", "denied", "decline", "declined", "reject", "rejected"],
]);
/** Words that make a yes doubtful even though they aren't a no by themselves. */
const DOUBT_WORDS = new Set(["not", "never", "wait", "hold"]);
const FILLER = new Set([
  ...["please", "pls", "thanks", "thank", "you", "ty", "thx", "and"],
  ...["that", "it", "is", "fine", "do", "ahead", "book", "send"],
]);

/** Capabilities whose approval needs a signed-in page, whatever the amount. */
const SIGNED_IN_CAPABILITIES: ReadonlySet<Capability> = new Set<Capability>([
  "purchase",
  "travel.book",
  "trust.manage",
  "network.invite",
]);

export type ApprovalStatus = "pending" | "approved" | "denied" | "expired";
/** `reply_code`: text the code back. `signed_in`: approve in the web app. */
export type ApprovalMethod = "reply_code" | "signed_in";

export interface Approval {
  id: string;
  /** The user this approval belongs to. Every lookup is scoped by it. */
  tenantId: string;
  /** The Sent instance the request came from. A reply must come from the same one. */
  instanceId: string;
  code: string;
  toolName: string;
  /** Hash of the exact arguments, checked again before the action runs. */
  argsHash: string;
  summary: string;
  capabilities: Capability[];
  amountUsd?: number;
  method: ApprovalMethod;
  status: ApprovalStatus;
  createdAt: Date;
  expiresAt: Date;
}

/** Storage for approvals. Implementations must scope every query by tenantId. */
export interface ApprovalRepository {
  /** Store a pending approval. Returns false if the tenant already has that code pending. */
  insertPending(approval: Approval): Promise<boolean>;
  findById(tenantId: string, id: string): Promise<Approval | undefined>;
  /** Pending and unexpired at `now`. */
  listPending(tenantId: string, now: Date): Promise<Approval[]>;
  /**
   * Atomically move a pending, unexpired approval to `status`. Returns undefined if it was
   * already settled or has expired, so two replies can't both win.
   */
  settle(
    tenantId: string,
    id: string,
    status: "approved" | "denied",
    now: Date,
  ): Promise<Approval | undefined>;
}

export interface ApprovalReply {
  approval: Approval;
  approved: boolean;
  /** What the owner said beyond a no and the code. Always empty for a yes. */
  remainder: string;
}

export type NewApproval = Pick<
  Approval,
  | "id"
  | "tenantId"
  | "instanceId"
  | "toolName"
  | "argsHash"
  | "summary"
  | "capabilities"
  | "amountUsd"
>;

/** Always has a letter and a digit, so an ordinary word is never a code. */
export function newApprovalCode(): string {
  for (;;) {
    let code = "";
    for (let i = 0; i < CODE_LENGTH; i++)
      code += CODE_ALPHABET.charAt(randomInt(CODE_ALPHABET.length));
    if (/[A-Z]/.test(code) && /[0-9]/.test(code)) return code;
  }
}

export function approvalMethodFor(
  capabilities: readonly Capability[],
  amountUsd?: number,
): ApprovalMethod {
  const money = amountUsd !== undefined && amountUsd !== 0;
  return money || capabilities.some((c) => SIGNED_IN_CAPABILITIES.has(c))
    ? "signed_in"
    : "reply_code";
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, nested]) => [key, sortKeys(nested)]),
  );
}

/** Hash JSON arguments so key order doesn't matter but any changed value does. */
export function hashArguments(toolName: string, args: unknown): string {
  // Round-trip first, so the hash covers what JSON storage would keep.
  const plain: unknown = JSON.parse(JSON.stringify(args ?? null));
  return createHash("sha256")
    .update(JSON.stringify([toolName, sortKeys(plain)]))
    .digest("hex");
}

function words(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[^a-z' ]+/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * Read a verdict from the words around a code. The first word decides. A yes that also
 * contains a no or a doubt is not a verdict, so the owner is asked again.
 */
export function parseVerdict(text: string): boolean | undefined {
  const all = words(text);
  const first = all[0];
  if (first === undefined) return undefined;
  if (NO_WORDS.has(first)) return false;
  const yes =
    YES_WORDS.has(first) ||
    YES_PHRASES.some((p) => all.slice(0, 2).join(" ") === p);
  if (!yes) return undefined;
  return all.some((w) => NO_WORDS.has(w) || DOUBT_WORDS.has(w))
    ? undefined
    : true;
}

/** Whether a piece of text is only verdict words, politeness and punctuation. */
function isFiller(part: string): boolean {
  // Letters and digits the word list can't read, such as "6" or "sí", count as content.
  const rest = part.replace(/[a-z'\u2018\u2019]+/gi, "");
  if (
    /[^\p{P}\s👍🙏✅]/u.test(rest.replace(/[\u{1F3FB}-\u{1F3FF}\uFE0F]/gu, ""))
  )
    return false;
  return words(part).every(
    (w) => YES_WORDS.has(w) || NO_WORDS.has(w) || FILLER.has(w),
  );
}

function remainderOf(text: string): string {
  const parts = text.trim().split(/\s+/);
  let i = 0;
  while (i < parts.length && isFiller(parts[i] ?? "")) i++;
  return parts
    .slice(i)
    .join(" ")
    .replace(/^[\s,.;:!-]+/, "")
    .trim();
}

/** Find the one pending approval a reply names, and whether it says yes. */
export function matchReply(
  text: string,
  pending: readonly Approval[],
): ApprovalReply | undefined {
  const codes = new Set(text.toUpperCase().match(/\b[A-Z0-9]{4}\b/g) ?? []);
  const named = pending.filter(
    (a) => a.method === "reply_code" && codes.has(a.code),
  );
  const approval = named[0];
  if (!approval || named.length > 1) return undefined;
  const rest = text.replace(new RegExp(`\\b${approval.code}\\b`, "gi"), " ");
  const approved = parseVerdict(rest);
  if (approved === undefined) return undefined;
  const remainder = remainderOf(rest);
  // Anything beyond the yes could change what the owner meant, and a question isn't a yes.
  if (approved && (remainder || rest.includes("?"))) return undefined;
  return { approval, approved, remainder };
}

export class ApprovalService {
  private readonly now: () => Date;
  private readonly ttlMs: number;

  constructor(
    private readonly repository: ApprovalRepository,
    options: { now?: () => Date; ttlMs?: number } = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.ttlMs = options.ttlMs ?? DEFAULT_APPROVAL_TTL_MS;
  }

  async create(input: NewApproval): Promise<Approval> {
    const createdAt = this.now();
    for (let attempt = 0; attempt < MAX_CODE_ATTEMPTS; attempt++) {
      const approval: Approval = {
        ...input,
        code: newApprovalCode(),
        method: approvalMethodFor(input.capabilities, input.amountUsd),
        status: "pending",
        createdAt,
        expiresAt: new Date(createdAt.getTime() + this.ttlMs),
      };
      if (await this.repository.insertPending(approval)) return approval;
    }
    throw new Error("Could not allocate an unused approval code.");
  }

  /**
   * Settle an approval from an inbound text. The caller must already have verified the
   * webhook signature and that the sender is the owner.
   */
  async settleReply(input: {
    tenantId: string;
    instanceId: string;
    text: string;
  }): Promise<ApprovalReply | undefined> {
    const pending = await this.repository.listPending(
      input.tenantId,
      this.now(),
    );
    const reply = matchReply(
      input.text,
      pending.filter((a) => a.instanceId === input.instanceId),
    );
    if (!reply) return undefined;
    const settled = await this.repository.settle(
      input.tenantId,
      reply.approval.id,
      reply.approved ? "approved" : "denied",
      this.now(),
    );
    return settled && { ...reply, approval: settled };
  }
}
