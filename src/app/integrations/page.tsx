import { Suspense, type ReactNode } from "react";
import type { Metadata } from "next";
import { io } from "next/cache";
import { headers } from "next/headers";
import { AccountsOff, Loading, SignInFirst } from "@/components/notice";
import { Page } from "@/components/page";
import { resolveWebAccount } from "@/lib/auth/session";
import { listTenantIntegrations } from "@/lib/composio/integrations";
import { appIfReady } from "@/lib/server";
import { formatTime } from "@/lib/time";
import { IntegrationCard } from "./integration-card";

export const metadata: Metadata = {
  title: "Connected Apps",
  robots: { index: false },
};

const APPS = {
  googlecalendar: {
    title: "Google Calendar",
    description:
      "Your assistant checks your free time and manages your events. Inviting guests or changing an event they’re in waits for your approval.",
  },
  gmail: {
    title: "Gmail",
    description:
      "Your assistant sends an email once you approve it. It can’t read or search your inbox.",
  },
} as const;

type Query = Promise<Record<string, string | string[] | undefined>>;

async function IntegrationsList({ query }: { query: Query }) {
  await io();
  const app = appIfReady();
  if (!app) return <AccountsOff />;
  const account = await resolveWebAccount(app.db, await headers(), app.now());
  const user = account?.user;
  const tenantId = user?.tenantIds[0];
  if (!tenantId) return <SignInFirst to="Connect Your Apps" />;

  const [items, { connected, pending, error }] = await Promise.all([
    listTenantIntegrations(app, tenantId, { syncPending: true }),
    query,
  ]);

  return (
    <div className="space-y-6">
      {connected && (
        <Result tone="border-sent-ok">
          {connected === "googlecalendar" ? "Google Calendar" : "Gmail"} is
          connected.
        </Result>
      )}
      {pending && (
        <Result tone="border-sent-wait">
          Google is still finishing. Reload this page in a few seconds.
        </Result>
      )}
      {error && (
        <Result tone="border-sent-danger">
          The app didn’t connect. Try again, and allow every permission Google
          asks about.
        </Result>
      )}
      <ul className="divide-y divide-sent-border border-y border-sent-border">
        {items.map((item) => (
          <li key={item.toolkit} className="py-6">
            <IntegrationCard
              toolkit={item.toolkit}
              title={APPS[item.toolkit].title}
              description={APPS[item.toolkit].description}
              configured={item.configured}
              status={item.status}
              since={
                item.connectedAt &&
                formatTime(new Date(item.connectedAt), user.timeZone)
              }
            />
          </li>
        ))}
      </ul>
    </div>
  );
}

function Result({ tone, children }: { tone: string; children: ReactNode }) {
  return (
    <p
      role="status"
      className={`rounded-lg border bg-sent-card px-4 py-3 text-sm text-sent-fg ${tone}`}
    >
      {children}
    </p>
  );
}

export default function IntegrationsPage({
  searchParams,
}: PageProps<"/integrations">) {
  return (
    <Page
      title="Connected Apps"
      intro="Choose what your assistant can use. Disconnecting an app cuts its access right away."
    >
      <Suspense fallback={<Loading />}>
        <IntegrationsList query={searchParams} />
      </Suspense>
    </Page>
  );
}
