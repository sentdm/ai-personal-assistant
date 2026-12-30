import { Suspense } from "react";
import { io } from "next/cache";
import { headers } from "next/headers";
import Link from "next/link";
import { listPendingWebApprovals } from "@/lib/approvals/web";
import { resolveWebAccount } from "@/lib/auth/session";
import { getApp } from "@/lib/server";
import { ApprovalCard } from "./approval-card";

async function ApprovalsList() {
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
  const user = account?.user;
  if (!user) {
    return (
      <div className="rounded-xl border border-sent-border bg-sent-card p-6 text-sm text-sent-muted-fg">
        <Link href="/signin" className="font-medium text-sent-accent underline">
          Sign in
        </Link>{" "}
        to review pending approvals.
      </div>
    );
  }

  const pending = (
    await Promise.all(
      user.tenantIds.map((tenantId) => listPendingWebApprovals(app, tenantId)),
    )
  ).flat();

  if (pending.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-sent-line-strong bg-sent-card p-8 text-center">
        <p className="text-sm font-medium text-sent-fg">
          Nothing waiting for approval
        </p>
        <p className="mt-1 text-xs text-sent-muted-fg">
          Emails and shared calendar changes will show up here before they go
          out.
        </p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      {pending.map((item) => (
        <ApprovalCard
          key={item.actionId}
          actionId={item.actionId}
          tenantId={item.tenantId}
          tool={item.tool}
          summary={item.summary}
          args={
            item.args && typeof item.args === "object"
              ? (item.args as Record<string, unknown>)
              : {}
          }
          argsJson={JSON.stringify(item.args, null, 2)}
          expiresAt={item.expiresAt}
        />
      ))}
    </div>
  );
}

export default function ApprovalsPage() {
  return (
    <main className="mx-auto flex w-full max-w-2xl flex-1 flex-col gap-6 px-5 py-12 sm:px-8">
      <div>
        <h1 className="font-display text-3xl text-sent-fg">Approvals</h1>
        <p className="mt-1.5 text-sm text-sent-muted-fg">
          Review actions before your assistant sends them.
        </p>
      </div>
      <Suspense
        fallback={<p className="text-sm text-sent-muted-fg">Loading…</p>}
      >
        <ApprovalsList />
      </Suspense>
    </main>
  );
}
