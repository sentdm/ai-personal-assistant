"use client";

import { useState } from "react";

interface ApprovalCardProps {
  actionId: string;
  tenantId: string;
  tool: string;
  summary: string;
  args: Record<string, unknown>;
  argsJson: string;
  expiresAt: string;
}

const TOOL_LABELS: Record<string, string> = {
  calendar_invite: "Calendar invite",
  calendar_move: "Move event",
  calendar_cancel: "Cancel event",
  email_send: "Send email",
  phone_call: "Phone call",
};

function formatArgValue(value: unknown): string {
  if (Array.isArray(value)) return value.map(String).join(", ");
  if (value === null || value === undefined) return "—";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

export function ApprovalCard({
  actionId,
  tenantId,
  tool,
  summary,
  args,
  argsJson,
  expiresAt,
}: ApprovalCardProps) {
  const [state, setState] = useState<
    "idle" | "submitting" | "approved" | "denied" | "error"
  >("idle");
  const [message, setMessage] = useState<string | null>(null);

  async function decide(decision: "approve" | "deny") {
    setState("submitting");
    setMessage(null);
    try {
      const response = await fetch(`/api/approvals/${actionId}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tenantId, decision }),
      });
      if (!response.ok) {
        setState("error");
        setMessage("Could not update approval. Refresh to see current status.");
        return;
      }
      setState(decision === "approve" ? "approved" : "denied");
    } catch {
      setState("error");
      setMessage("Network error. Try again.");
    }
  }

  const entries = Object.entries(args);
  const formattedExpiry = new Date(expiresAt).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

  const settled = state === "approved" || state === "denied";
  const label = TOOL_LABELS[tool] ?? tool;

  return (
    <article
      className={`rounded-xl border p-5 transition-colors ${
        settled
          ? "border-sent-border bg-sent-card"
          : "border-amber-500/50 bg-amber-500/5"
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-2">
          <span
            aria-hidden="true"
            className={`size-2 rounded-full ${
              state === "approved"
                ? "bg-emerald-500"
                : state === "denied"
                  ? "bg-sent-muted-fg"
                  : "bg-amber-500"
            }`}
          />
          <span className="font-medium text-sent-fg">
            {state === "approved"
              ? "Approved"
              : state === "denied"
                ? "Denied"
                : label}
          </span>
        </div>
        <time className="font-mono text-[11px] text-sent-muted-fg tabular-nums">
          Expires {formattedExpiry}
        </time>
      </div>

      <p className="mt-2.5 text-[15px] leading-snug font-medium text-pretty text-sent-fg">
        {summary}
      </p>

      {entries.length > 0 && (
        <dl className="mt-3 grid grid-cols-[minmax(88px,max-content)_minmax(0,1fr)] gap-x-4 gap-y-2 rounded-lg border border-sent-border bg-sent-card/90 px-3.5 py-3 text-sm">
          {entries.map(([key, value]) => (
            <div key={key} className="contents">
              <dt className="font-mono text-xs text-sent-muted-fg">{key}</dt>
              <dd className="min-w-0 break-words whitespace-pre-wrap text-sent-fg">
                {formatArgValue(value)}
              </dd>
            </div>
          ))}
        </dl>
      )}

      <details className="mt-2.5 text-xs text-sent-muted-fg">
        <summary className="cursor-pointer select-none hover:text-sent-fg">
          Raw details
        </summary>
        <pre className="mt-2 overflow-x-auto rounded-lg border border-sent-border bg-sent-muted p-3 font-mono text-[11px] text-sent-fg">
          {argsJson}
        </pre>
      </details>

      {settled ? (
        <p
          role="status"
          className="mt-4 flex items-center gap-2 rounded-lg border border-sent-border bg-sent-muted px-3 py-2 text-sm font-medium text-sent-fg"
        >
          <span
            aria-hidden="true"
            className={
              state === "approved"
                ? "text-emerald-600 dark:text-emerald-400"
                : "text-sent-muted-fg"
            }
          >
            {state === "approved" ? "✓" : "×"}
          </span>
          {state === "approved" ? "Approved." : "Denied and cancelled."}
        </p>
      ) : (
        <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
          {message && (
            <span
              role="alert"
              className="mr-auto text-xs text-red-600 dark:text-red-400"
            >
              {message}
            </span>
          )}
          <button
            type="button"
            disabled={state === "submitting"}
            onClick={() => void decide("deny")}
            className="rounded-lg border border-sent-line-strong bg-sent-card px-3.5 py-1.5 text-sm font-medium text-sent-fg transition-colors hover:border-sent-fg disabled:opacity-50"
          >
            Deny
          </button>
          <button
            type="button"
            disabled={state === "submitting"}
            onClick={() => void decide("approve")}
            className="rounded-lg bg-sent-fg px-3.5 py-1.5 text-sm font-medium text-sent-bg transition-opacity hover:opacity-90 disabled:opacity-50"
          >
            {state === "submitting" ? "Working…" : "Approve"}
          </button>
        </div>
      )}
    </article>
  );
}
