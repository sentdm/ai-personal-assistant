import { Suspense } from "react";
import { eq } from "drizzle-orm";
import { io } from "next/cache";
import { headers } from "next/headers";
import Link from "next/link";
import { listPendingWebApprovals } from "@/lib/approvals/web";
import { resolveWebAccount } from "@/lib/auth/session";
import { listTenantIntegrations } from "@/lib/composio/integrations";
import { provisions, senderProfiles } from "@/lib/db/schema";
import { getApp } from "@/lib/server";
import { AccountControls } from "./account-controls";

async function AccountDetails() {
  await io();
  const requestHeaders = await headers();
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
  if (!account) {
    return (
      <div className="rounded-xl border border-sent-border bg-sent-card p-6 text-sm text-sent-muted-fg">
        <Link href="/signin" className="font-medium text-sent-accent underline">
          Sign in
        </Link>{" "}
        to manage your account.
      </div>
    );
  }

  const tenantId = account.user?.tenantIds[0];
  let assignedNumber: string | undefined;
  let ready = false;
  let pendingCount = 0;
  let activeIntegrations = 0;

  if (tenantId) {
    const [info, pending, ints] = await Promise.all([
      app.db.system(async (tx) => {
        const [num] = await tx
          .select({ phone: senderProfiles.phone })
          .from(senderProfiles)
          .where(eq(senderProfiles.tenantId, tenantId))
          .limit(1);
        const [prov] = await tx
          .select({ finishedAt: provisions.finishedAt })
          .from(provisions)
          .where(eq(provisions.tenantId, tenantId))
          .limit(1);
        return { num, prov };
      }),
      listPendingWebApprovals(app, tenantId),
      listTenantIntegrations(app, tenantId),
    ]);
    assignedNumber = info.num?.phone ?? undefined;
    ready = Boolean(info.prov?.finishedAt);
    pendingCount = pending.length;
    activeIntegrations = ints.filter((i) => i.status === "active").length;
  }

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,0.85fr)]">
      <div className="space-y-4">
        <section className="overflow-hidden rounded-xl border border-sent-border bg-sent-card">
          <header className="flex items-center justify-between border-b border-sent-border px-5 py-3.5">
            <h2 className="text-sm font-medium text-sent-fg">{account.name}</h2>
            {assignedNumber && (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-sent-border bg-sent-bg px-2.5 py-0.5 font-mono text-[11px] text-sent-fg">
                <span
                  aria-hidden="true"
                  className={`size-1.5 rounded-full ${ready ? "bg-emerald-500" : "bg-amber-500"}`}
                />
                {ready ? "Active" : "Setting up"}
              </span>
            )}
          </header>

          <dl className="divide-y divide-sent-border text-sm">
            {account.email && (
              <div className="flex items-baseline justify-between gap-4 px-5 py-3">
                <dt className="text-xs text-sent-muted-fg">Email</dt>
                <dd className="min-w-0 truncate text-right text-sent-fg">
                  {account.email}
                </dd>
              </div>
            )}
            <div className="flex items-baseline justify-between gap-4 px-5 py-3">
              <dt className="text-xs text-sent-muted-fg">Assistant number</dt>
              <dd className="min-w-0 text-right font-mono font-medium text-sent-fg">
                {assignedNumber ?? "Not assigned"}
              </dd>
            </div>
            <div className="flex items-baseline justify-between gap-4 px-5 py-3">
              <dt className="text-xs text-sent-muted-fg">Connected apps</dt>
              <dd className="font-mono text-sent-fg tabular-nums">
                {activeIntegrations}
              </dd>
            </div>
            <div className="flex items-baseline justify-between gap-4 px-5 py-3">
              <dt className="text-xs text-sent-muted-fg">Pending approvals</dt>
              <dd className="font-mono text-sent-fg tabular-nums">
                {pendingCount}
              </dd>
            </div>
          </dl>

          <div className="flex flex-wrap items-center gap-2 border-t border-sent-border bg-sent-muted/50 px-5 py-3.5 text-sm">
            {assignedNumber ? (
              <a
                href={`sms:${assignedNumber}`}
                className="rounded-lg bg-sent-accent px-3.5 py-1.5 font-medium text-sent-accent-fg transition-opacity hover:opacity-90"
              >
                Text assistant
              </a>
            ) : (
              <Link
                href="/signup"
                className="rounded-lg bg-sent-accent px-3.5 py-1.5 font-medium text-sent-accent-fg transition-opacity hover:opacity-90"
              >
                Get your number
              </Link>
            )}
            <Link
              href="/integrations"
              className="rounded-lg border border-sent-line-strong bg-sent-card px-3.5 py-1.5 font-medium text-sent-fg transition-colors hover:border-sent-fg"
            >
              Connected apps
            </Link>
            <Link
              href="/approvals"
              className="rounded-lg border border-sent-line-strong bg-sent-card px-3.5 py-1.5 font-medium text-sent-fg transition-colors hover:border-sent-fg"
            >
              Approvals{pendingCount > 0 ? ` (${pendingCount})` : ""}
            </Link>
          </div>
        </section>
      </div>

      <AccountControls tenantId={tenantId} />
    </div>
  );
}

export default function AccountPage() {
  return (
    <main className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-6 px-5 py-12 sm:px-8">
      <h1 className="font-display text-3xl text-sent-fg">Account</h1>
      <Suspense
        fallback={<p className="text-sm text-sent-muted-fg">Loading…</p>}
      >
        <AccountDetails />
      </Suspense>
    </main>
  );
}
