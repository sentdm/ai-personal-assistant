import "server-only";
import { createComposioClient } from "@/lib/composio/client";
import type { ComposioRuntime } from "@/lib/composio/integrations";
import type { Database } from "@/lib/db/client";
import type { Env } from "@/lib/env";
import type { Vault } from "@/lib/vault";
import { createPageFetcher, type FetchPage } from "@/lib/web/fetch-page";
import type { CalendarProvider } from "./calendar";
import { composioCalendar } from "./composio-calendar";
import { composioEmailSend } from "./composio-email";
import type { EmailReadProvider, EmailSendProvider } from "./email";
import { exaSearch } from "./exa";
import { fakeCalendar } from "./fake-calendar";
import { fakeEmail } from "./fake-email";
import { googleCalendar } from "./google-calendar";
import { limitedSearch } from "./limited-search";
import { fixedSearch, type SearchProvider } from "./search";

/**
 * Outside services, opened for one tenant at a time. One that is missing hides the tools that
 * need it, and the skills that need those tools.
 */
export interface Providers {
  calendar?: (tenantId: string) => CalendarProvider;
  /** Read/search inbox access. Never set in production (D4: send-only Gmail). */
  emailRead?: (tenantId: string) => EmailReadProvider;
  /** Send-only email behind D6 approvals. */
  emailSend?: (tenantId: string) => EmailSendProvider;
  search?: SearchProvider;
  fetchPage: FetchPage;
}

export type ProviderName = "calendar" | "emailRead" | "emailSend" | "search";

/** For a tool that names this provider in `needs`, so it is there whenever the tool runs. */
export function provider<K extends ProviderName>(
  providers: Providers,
  name: K,
): NonNullable<Providers[K]> {
  const found = providers[name];
  if (!found) throw new Error(`There is no ${name} provider.`);
  return found;
}

export function composioRuntimeFromEnv(env: Env): ComposioRuntime | undefined {
  if (!env.COMPOSIO_API_KEY) return undefined;
  const authConfigs = {
    ...(env.COMPOSIO_GOOGLE_CALENDAR_AUTH_CONFIG_ID && {
      googlecalendar: env.COMPOSIO_GOOGLE_CALENDAR_AUTH_CONFIG_ID,
    }),
    ...(env.COMPOSIO_GMAIL_AUTH_CONFIG_ID && {
      gmail: env.COMPOSIO_GMAIL_AUTH_CONFIG_ID,
    }),
  };
  const base = (env.APP_BASE_URL ?? "").replace(/\/$/, "");
  return {
    client: createComposioClient({
      apiKey: env.COMPOSIO_API_KEY,
      baseUrl: env.COMPOSIO_API_BASE_URL,
    }),
    authConfigs,
    integrationsUrl: base ? `${base}/integrations` : "/integrations",
  };
}

/**
 * The only providers used with the real Sent. Never add a fake here: the assistant would tell a
 * real person it had done something that never happened.
 *
 * Production Gmail is strictly send-only (D4): `emailRead` is never populated here.
 */
export function realProviders(
  env: Env,
  {
    db,
    vault,
    composio = composioRuntimeFromEnv(env),
  }: { db: Database; vault: Vault; composio?: ComposioRuntime },
): Providers {
  const {
    GOOGLE_CLIENT_ID: clientId,
    GOOGLE_CLIENT_SECRET: clientSecret,
    EXA_API_KEY: exaKey,
  } = env;

  const calendar = composio?.authConfigs.googlecalendar
    ? composioCalendar({
        db,
        client: composio.client,
        integrationsUrl: composio.integrationsUrl,
      })
    : clientId && clientSecret
      ? googleCalendar({ db, vault, clientId, clientSecret })
      : undefined;

  const emailSend = composio?.authConfigs.gmail
    ? composioEmailSend({
        db,
        client: composio.client,
        integrationsUrl: composio.integrationsUrl,
      })
    : undefined;

  return {
    ...(calendar && { calendar }),
    ...(emailSend && { emailSend }),
    ...(exaKey && {
      search: limitedSearch(exaSearch(exaKey), {
        db,
        monthlyCapUsd: env.SEARCH_MONTHLY_CAP_USD,
      }),
    }),
    fetchPage: createPageFetcher(),
  };
}

/** For this machine only. */
export function fakeProviders(db: Database): Providers {
  return {
    calendar: (tenantId) => fakeCalendar(db, tenantId),
    emailRead: (tenantId) => fakeEmail(db, tenantId),
    emailSend: (tenantId) => fakeEmail(db, tenantId),
    search: fixedSearch,
    fetchPage: createPageFetcher(),
  };
}
