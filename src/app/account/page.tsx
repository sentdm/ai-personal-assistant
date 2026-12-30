import { Suspense, type ReactNode } from "react";
import type { Metadata } from "next";
import { eq } from "drizzle-orm";
import { io } from "next/cache";
import { headers } from "next/headers";
import Link from "next/link";
import { AccountsOff, Loading, SignInFirst } from "@/components/notice";
import { Page } from "@/components/page";
import { readable } from "@/components/phone-number";
import type { App } from "@/lib/app";
import { listPendingWebApprovals } from "@/lib/approvals/web";
import { resolveWebAccount } from "@/lib/auth/session";
import { listTenantIntegrations } from "@/lib/composio/integrations";
import { provisions, senderProfiles } from "@/lib/db/schema";
import { callsReachAgent } from "@/lib/provisioning/voice";
import { appIfReady } from "@/lib/server";
import { AccountControls } from "./account-controls";

export const metadata: Metadata = {
  title: "Account",
  robots: { index: false },
};

async function assistantOf(app: App, tenantId: string) {
  const [info, pending, apps] = await Promise.all([
    app.db.system(async (tx) => {
      const [profile] = await tx
        .select({
          phone: senderProfiles.phone,
          sentProfileId: senderProfiles.sentProfileId,
        })
        .from(senderProfiles)
        .where(eq(senderProfiles.tenantId, tenantId))
        .limit(1);
      const [setup] = await tx
        .select({ finishedAt: provisions.finishedAt })
        .from(provisions)
        .where(eq(provisions.tenantId, tenantId))
        .limit(1);
      return { ...profile, ready: Boolean(setup?.finishedAt) };
    }),
    listPendingWebApprovals(app, tenantId),
    listTenantIntegrations(app, tenantId),
  ]);
  const { phone: number, ready, sentProfileId } = info;
  return {
    ...{ number, ready },
    calls:
      ready && sentProfileId
        ? await app.sentFor(sentProfileId).then(callsReachAgent, () => false)
        : false,
    pending: pending.length,
    apps: apps.filter((item) => item.status === "active").length,
  };
}

async function AccountDetails() {
  await io();
  const app = appIfReady();
  if (!app) return <AccountsOff />;
  const account = await resolveWebAccount(app.db, await headers(), app.now());
  if (!account) return <SignInFirst to="See Your Account" />;

  const tenantId = account.user?.tenantIds[0];
  const assistant = tenantId && (await assistantOf(app, tenantId));
  const number = assistant ? assistant.number : undefined;

  return (
    <div className="grid items-start gap-12 lg:grid-cols-[minmax(0,1fr)_20rem]">
      <div className="space-y-8">
        <section
          aria-labelledby="assistant-number"
          className="rounded-2xl border border-sent-border bg-sent-card p-6 sm:p-8"
        >
          <h2
            id="assistant-number"
            className="text-sm font-medium text-sent-muted-fg"
          >
            Your Assistant’s Number
          </h2>
          {number && assistant ? (
            <>
              <p className="mt-1 text-3xl font-semibold tracking-tight break-words text-sent-fg tabular-nums sm:text-4xl">
                {readable(number)}
              </p>
              <p className="mt-2 flex items-center gap-2 text-sm text-sent-muted-fg">
                <span
                  aria-hidden="true"
                  className={`size-2 rounded-full ${assistant.ready ? "bg-sent-ok" : "bg-sent-wait"}`}
                />
                {!assistant.ready
                  ? "Setting up. Don’t text it yet."
                  : assistant.calls
                    ? "Ready for texts and calls"
                    : "Ready for texts. Calls can take an hour or more to start."}
              </p>
              {assistant.ready && (
                <div className="mt-6 flex flex-wrap gap-2.5">
                  <a href={`sms:${number}`} className="btn btn-primary">
                    Text Your Assistant
                  </a>
                  {assistant.calls && (
                    <a href={`tel:${number}`} className="btn">
                      Call Your Assistant
                    </a>
                  )}
                </div>
              )}
            </>
          ) : (
            <>
              <p className="mt-2 max-w-prose text-base text-pretty text-sent-fg">
                You don’t have a number yet. Turn on text messages to get one.
              </p>
              <Link href="/signup" className="btn btn-primary mt-5">
                Get Your Number
              </Link>
            </>
          )}
        </section>

        <dl className="divide-y divide-sent-border border-y border-sent-border text-base sm:text-sm">
          <Row label="Name">{account.name}</Row>
          {account.email && <Row label="Email">{account.email}</Row>}
          {assistant && (
            <>
              <Row label="Connected Apps">
                <Link href="/integrations" className="link tabular-nums">
                  {assistant.apps === 0
                    ? "Connect an App"
                    : `${assistant.apps} connected`}
                </Link>
              </Row>
              <Row label="Approvals">
                <Link href="/approvals" className="link tabular-nums">
                  {assistant.pending === 0
                    ? "None waiting"
                    : `${assistant.pending} waiting`}
                </Link>
              </Row>
            </>
          )}
        </dl>
      </div>
      <AccountControls tenantId={tenantId} />
    </div>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-6 py-3.5">
      <dt className="shrink-0 text-sent-muted-fg">{label}</dt>
      <dd className="min-w-0 truncate text-right text-sent-fg">{children}</dd>
    </div>
  );
}

export default function AccountPage() {
  return (
    <Page
      wide
      title="Account"
      intro="Your assistant’s number, your apps, and what’s waiting for you."
    >
      <Suspense fallback={<Loading />}>
        <AccountDetails />
      </Suspense>
    </Page>
  );
}
