"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { FormError } from "@/components/field";

type Status = "disconnected" | "pending" | "active" | "expired" | "revoked";

const STATUS: Record<Status, { dot: string; label: string; action: string }> = {
  active: { dot: "bg-sent-ok", label: "Connected", action: "Reconnect" },
  pending: {
    dot: "bg-sent-wait",
    label: "Not finished",
    action: "Finish Connecting",
  },
  expired: { dot: "bg-sent-danger", label: "Expired", action: "Reconnect" },
  revoked: {
    dot: "bg-sent-danger",
    label: "Access removed",
    action: "Reconnect",
  },
  disconnected: {
    dot: "bg-sent-line-strong",
    label: "Not connected",
    action: "Connect",
  },
};

export function IntegrationCard(props: {
  toolkit: "googlecalendar" | "gmail";
  title: string;
  description: string;
  configured: boolean;
  status: Status;
  /** When it was connected, in the owner's time zone. */
  since: string | null;
}) {
  const { toolkit, title, description, configured, status, since } = props;
  const router = useRouter();
  const [busy, setBusy] = useState<"connecting" | "disconnecting" | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const { dot, label, action } = STATUS[status];

  const post = (path: "connect" | "disconnect") =>
    fetch(`/api/integrations/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ toolkit }),
    }).catch(() => null);

  async function connect() {
    setBusy("connecting");
    setProblem(null);
    const response = await post("connect");
    const data = (await response?.json().catch(() => null)) as {
      redirectUrl?: string;
    } | null;
    if (response?.ok && data?.redirectUrl) {
      window.location.assign(data.redirectUrl);
      return;
    }
    setBusy(null);
    setProblem(`Couldn’t open ${title}. Wait a moment, then try again.`);
  }

  async function disconnect() {
    setBusy("disconnecting");
    setProblem(null);
    const response = await post("disconnect");
    setBusy(null);
    if (!response?.ok) {
      setProblem(`${title} is still connected. Try again.`);
      return;
    }
    setConfirming(false);
    router.refresh();
  }

  return (
    <article className="space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 translate="no" className="text-lg font-semibold text-sent-fg">
          {title}
        </h2>
        <p className="flex items-center gap-2 text-sm text-sent-muted-fg">
          <span aria-hidden="true" className={`size-2 rounded-full ${dot}`} />
          {label}
        </p>
      </div>
      <p className="max-w-prose text-base leading-relaxed text-pretty text-sent-muted-fg">
        {description}
      </p>
      {since && status === "active" && (
        <p className="text-sm text-sent-muted-fg tabular-nums">
          Connected {since}
        </p>
      )}
      {problem && <FormError>{problem}</FormError>}

      {!configured ? (
        <p className="text-sm text-sent-muted-fg">
          This site isn’t set up for {title} yet.
        </p>
      ) : confirming ? (
        <div role="group" aria-label={`Disconnect ${title}?`} className="pt-1">
          <p className="mb-3 text-sm font-medium text-sent-fg">
            Your assistant loses access to {title} right away.
          </p>
          <div className="flex flex-wrap gap-2.5">
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => void disconnect()}
              className="btn btn-danger"
            >
              {busy ? "Disconnecting…" : `Disconnect ${title}`}
            </button>
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => setConfirming(false)}
              className="btn"
            >
              Keep It Connected
            </button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2.5 pt-1">
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => void connect()}
            className={status === "active" ? "btn" : "btn btn-primary"}
          >
            {busy === "connecting" ? "Opening Google…" : action}
          </button>
          {status !== "disconnected" && (
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => setConfirming(true)}
              className="btn"
            >
              Disconnect
            </button>
          )}
        </div>
      )}
    </article>
  );
}
