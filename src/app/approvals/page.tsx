import { Suspense } from "react";
import type { Metadata } from "next";
import { io } from "next/cache";
import { headers } from "next/headers";
import { AccountsOff, Loading, Notice, SignInFirst } from "@/components/notice";
import { Page } from "@/components/page";
import { listPendingWebApprovals } from "@/lib/approvals/web";
import { resolveWebAccount } from "@/lib/auth/session";
import { appIfReady } from "@/lib/server";
import { formatTime } from "@/lib/time";
import { ApprovalCard } from "./approval-card";

export const metadata: Metadata = {
  title: "Approvals",
  robots: { index: false },
};

async function ApprovalsList() {
  await io();
  const app = appIfReady();
  if (!app) return <AccountsOff />;
  const account = await resolveWebAccount(app.db, await headers(), app.now());
  const user = account?.user;
  if (!user) return <SignInFirst to="Review Approvals" />;

  const pending = (
    await Promise.all(
      user.tenantIds.map((tenantId) => listPendingWebApprovals(app, tenantId)),
    )
  ).flat();

  if (pending.length === 0)
    return (
      <Notice title="Nothing Is Waiting for You">
        When your assistant wants to email someone, invite them, or change an
        event they’re in, it shows up here and in your texts.
      </Notice>
    );

  return (
    <ul className="flex flex-col gap-5">
      {pending.map((item) => (
        <li key={item.actionId}>
          <ApprovalCard
            actionId={item.actionId}
            tenantId={item.tenantId}
            tool={item.tool}
            summary={item.summary}
            details={detailsOf(item.args)}
            expires={formatTime(new Date(item.expiresAt), user.timeZone)}
          />
        </li>
      ))}
    </ul>
  );
}

/** The saved arguments as text, so nobody approves something the summary left out. */
function detailsOf(args: unknown): [name: string, value: string][] {
  if (!args || typeof args !== "object") return [];
  return Object.entries(args).map(([name, value]) => [
    name,
    Array.isArray(value)
      ? value.map(String).join(", ")
      : typeof value === "string"
        ? value
        : JSON.stringify(value),
  ]);
}

export default function ApprovalsPage() {
  return (
    <Page
      title="Approvals"
      intro="Your assistant does none of this until you say yes."
    >
      <Suspense fallback={<Loading />}>
        <ApprovalsList />
      </Suspense>
    </Page>
  );
}
