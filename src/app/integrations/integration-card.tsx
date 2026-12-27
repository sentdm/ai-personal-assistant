"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

const STATUS_STYLE: Record<
  "disconnected" | "pending" | "active" | "expired" | "revoked",
  { dot: string; label: string }
> = {
  active: { dot: "bg-emerald-500", label: "Active" },
  pending: { dot: "bg-amber-500", label: "Pending" },
  expired: { dot: "bg-red-500", label: "Expired" },
  revoked: { dot: "bg-red-500", label: "Revoked" },
  disconnected: { dot: "bg-sent-muted-fg/50", label: "Not connected" },
};

export function IntegrationCard(props: {
  toolkit: "googlecalendar" | "gmail";
  title: string;
  scopeBadge: string;
  description: string;
  configured: boolean;
  status: "disconnected" | "pending" | "active" | "expired" | "revoked";
  connectedAt: string | null;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function connect() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/integrations/connect", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ toolkit: props.toolkit }),
      });
      const data = (await res.json()) as {
        redirectUrl?: string;
        error?: string;
      };
      if (!res.ok || !data.redirectUrl) {
        setError(data.error ?? "Could not start connection.");
        setBusy(false);
        return;
      }
      window.location.href = data.redirectUrl;
    } catch {
      setError("Network error while starting connection.");
      setBusy(false);
    }
  }

  async function disconnect() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/integrations/disconnect", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ toolkit: props.toolkit }),
      });
      if (!res.ok) {
        setError("Could not disconnect right now.");
        setBusy(false);
        return;
      }
      router.refresh();
    } catch {
      setError("Network error while disconnecting.");
    } finally {
      setBusy(false);
    }
  }

  const isConnected = props.status === "active";
  const badge = STATUS_STYLE[props.status];

  return (
    <article className="rounded-xl border border-sent-border bg-sent-card p-5 transition-colors hover:border-sent-line-strong">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-medium text-sent-fg">
              {props.title}
            </h2>
            <span className="rounded-full border border-sent-border bg-sent-muted px-2 py-0.5 font-mono text-[10px] tracking-wide text-sent-muted-fg uppercase">
              {props.scopeBadge}
            </span>
          </div>
          <p className="text-sm leading-relaxed text-pretty text-sent-muted-fg">
            {props.description}
          </p>
        </div>

        <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-sent-border bg-sent-bg px-2.5 py-1 font-mono text-[11px] text-sent-fg">
          <span
            aria-hidden="true"
            className={`size-1.5 rounded-full ${badge.dot}`}
          />
          {badge.label}
        </span>
      </div>

      {props.connectedAt && isConnected && (
        <p className="mt-3 font-mono text-[11px] text-sent-muted-fg tabular-nums">
          Connected{" "}
          {new Date(props.connectedAt).toLocaleString(undefined, {
            month: "short",
            day: "numeric",
            hour: "numeric",
            minute: "2-digit",
          })}
        </p>
      )}

      {error && (
        <p role="alert" className="mt-3 text-xs text-red-600 dark:text-red-400">
          {error}
        </p>
      )}

      <div className="mt-4 flex flex-wrap items-center gap-2">
        {props.configured ? (
          <>
            <button
              type="button"
              disabled={busy}
              onClick={connect}
              className="rounded-lg bg-sent-accent px-3.5 py-1.5 text-sm font-medium text-sent-accent-fg transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {busy
                ? "Working…"
                : isConnected
                  ? "Reconnect"
                  : props.status === "pending"
                    ? "Continue connect"
                    : "Connect"}
            </button>
            {props.status !== "disconnected" && (
              <button
                type="button"
                disabled={busy}
                onClick={disconnect}
                className="rounded-lg border border-sent-line-strong bg-sent-bg px-3.5 py-1.5 text-sm font-medium text-sent-fg transition-colors hover:border-sent-fg disabled:opacity-50"
              >
                Disconnect
              </button>
            )}
          </>
        ) : (
          <p className="text-xs text-sent-muted-fg">
            Not enabled on this environment yet.
          </p>
        )}
      </div>
    </article>
  );
}
