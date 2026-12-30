"use client";

import { useState } from "react";

interface ApprovalCardProps {
  actionId: string;
  tenantId: string;
  tool: string;
  summary: string;
  /** Exactly what is saved and would run. */
  details: [name: string, value: string][];
  expires: string;
}

const TOOL_LABELS: Record<string, string> = {
  calendar_invite: "Calendar invite",
  calendar_move: "Move an event",
  calendar_cancel: "Cancel an event",
  email_send: "Send an email",
  phone_call: "Phone call",
};

const SETTLED = {
  approved: "Approved. Your assistant is on it.",
  denied: "Denied. Nothing was sent.",
} as const;

export function ApprovalCard(props: ApprovalCardProps) {
  const { actionId, tenantId, tool, summary, details, expires } = props;
  const [settled, setSettled] = useState<keyof typeof SETTLED | null>(null);
  const [sending, setSending] = useState<"approve" | "deny" | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const label = TOOL_LABELS[tool] ?? tool;

  async function decide(decision: "approve" | "deny") {
    setSending(decision);
    setProblem(null);
    const response = await fetch(`/api/approvals/${actionId}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tenantId, decision }),
    }).catch(() => null);
    setSending(null);
    if (response?.ok)
      setSettled(decision === "approve" ? "approved" : "denied");
    else
      setProblem(
        response
          ? "This was already answered or has expired. Reload the page to see what’s left."
          : "That didn’t go through. Check your connection and try again.",
      );
  }

  return (
    <article className="rounded-2xl border border-sent-border bg-sent-card p-6">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-sm text-sent-muted-fg">
        <span className="font-medium text-sent-wait">{label}</span>
        <span className="tabular-nums">Expires {expires}</span>
      </div>
      <h2 className="mt-2 text-lg leading-snug font-semibold text-pretty break-words text-sent-fg">
        {summary}
      </h2>

      {/* A call's only detail is Sent's ID for it. */}
      {details.length > 0 && tool !== "phone_call" && (
        <dl className="mt-4 divide-y divide-sent-border border-y border-sent-border text-sm">
          {details.map(([name, value]) => (
            <div key={name} className="flex gap-4 py-2.5">
              <dt
                translate="no"
                className="w-24 shrink-0 font-mono text-xs leading-5 break-words text-sent-muted-fg"
              >
                {name}
              </dt>
              <dd className="min-w-0 break-words whitespace-pre-wrap text-sent-fg">
                {value}
              </dd>
            </div>
          ))}
        </dl>
      )}

      <div aria-live="polite" className="mt-5">
        {settled ? (
          <p className="text-base font-medium text-sent-fg">
            {SETTLED[settled]}
          </p>
        ) : (
          <div className="flex flex-wrap gap-2.5">
            <button
              type="button"
              disabled={sending !== null}
              onClick={() => void decide("approve")}
              className="btn btn-primary"
            >
              {sending === "approve" ? "Approving…" : "Approve"}
            </button>
            <button
              type="button"
              disabled={sending !== null}
              onClick={() => void decide("deny")}
              className="btn"
            >
              {sending === "deny" ? "Denying…" : "Deny"}
            </button>
          </div>
        )}
        {problem && (
          <p className="mt-3 text-sm text-pretty text-sent-danger">{problem}</p>
        )}
      </div>
    </article>
  );
}
