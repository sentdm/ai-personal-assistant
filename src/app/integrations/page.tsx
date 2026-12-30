import { Suspense } from "react";
import { io } from "next/cache";
import { headers } from "next/headers";
import Link from "next/link";
import { resolveWebAccount } from "@/lib/auth/session";
import { listTenantIntegrations } from "@/lib/composio/integrations";
import { getApp } from "@/lib/server";
import { IntegrationCard } from "./integration-card";

const DESCRIPTIONS = {
  googlecalendar: {
    title: "Google Calendar",
    scopeBadge: "Calendar",
    description:
      "Check free time and manage events. Inviting guests or changing shared events waits for your approval.",
  },
  gmail: {
    title: "Gmail",
    scopeBadge: "Send only",
    description:
      "Send emails after you approve each draft. Your assistant cannot read or search your inbox.",
  },
} as const;

async function IntegrationsList(props: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await io();
  const [requestHeaders, query] = await Promise.all([
    headers(),
    props.searchParams,
  ]);

  let app;
  try {
    app = getApp();
  } catch {
    return (
      <div className="rounded-xl border border-sent-border bg-sent-card p-6 text-sm text-sent-muted-fg">
        Service is temporarily unavailable.
      </div>
    );
  }

  const account = await resolveWebAccount(app.db, requestHeaders, app.now());
  const tenantId = account?.user?.tenantIds[0];
  if (!tenantId) {
    return (
      <div className="rounded-xl border border-sent-border bg-sent-card p-6 text-sm text-sent-muted-fg">
        <Link href="/signin" className="font-medium text-sent-accent underline">
          Sign in
        </Link>{" "}
        to connect Google Calendar or Gmail.
      </div>
    );
  }

  const items = await listTenantIntegrations(app, tenantId, {
    syncPending: true,
  });

  const connected =
    typeof query.connected === "string" ? query.connected : null;
  const pending = typeof query.pending === "string" ? query.pending : null;
  const error = typeof query.error === "string" ? query.error : null;

  return (
    <div className="space-y-4">
      {connected && (
        <p
          role="status"
          className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-4 py-3 text-sm text-sent-fg"
        >
          Connected{" "}
          {connected === "googlecalendar" ? "Google Calendar" : "Gmail"}.
        </p>
      )}
      {pending && (
        <p
          role="status"
          className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm text-sent-fg"
        >
          Finishing connection. Refresh in a few seconds if it stays pending.
        </p>
      )}
      {error && (
        <p
          role="alert"
          className="rounded-xl border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-sent-fg"
        >
          Could not connect ({error}). Try again.
        </p>
      )}

      <div className="flex flex-col gap-4">
        {items.map((item) => (
          <IntegrationCard
            key={item.toolkit}
            toolkit={item.toolkit}
            title={DESCRIPTIONS[item.toolkit].title}
            scopeBadge={DESCRIPTIONS[item.toolkit].scopeBadge}
            description={DESCRIPTIONS[item.toolkit].description}
            configured={item.configured}
            status={item.status}
            connectedAt={item.connectedAt}
          />
        ))}
      </div>
    </div>
  );
}

export default function IntegrationsPage(props: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  return (
    <main className="mx-auto flex w-full max-w-2xl flex-1 flex-col gap-6 px-5 py-12 sm:px-8">
      <div>
        <h1 className="font-display text-3xl text-sent-fg">Connected apps</h1>
        <p className="mt-1.5 text-sm text-sent-muted-fg">
          Connect apps your assistant can use. Disconnecting removes access
          right away.
        </p>
      </div>
      <Suspense
        fallback={<p className="text-sm text-sent-muted-fg">Loading…</p>}
      >
        <IntegrationsList searchParams={props.searchParams} />
      </Suspense>
    </main>
  );
}
