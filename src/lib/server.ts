import "server-only";
import { after } from "next/server";
import { DEFAULT_LIMITS, type App } from "@/lib/app";
import { isAuthConfigured } from "@/lib/auth/better-auth";
import { createDatabase } from "@/lib/db/client";
import { EnvError, getEnv, isLoopback, requireEnv } from "@/lib/env";
import { runDueJobs } from "@/lib/jobs/run";
import {
  composioRuntimeFromEnv,
  fakeProviders,
  realProviders,
} from "@/lib/providers";
import { profileClients } from "@/lib/profile-clients";
import { profileClientFactory } from "@/lib/sent/client";
import { toolsFor } from "@/lib/tools";
import { vaultFromEnv } from "@/lib/vault";

let app: App | undefined;

/** The real app, built on first use so `next build` works without secrets. */
export function getApp(): App {
  return (app ??= createApp());
}

function createApp(): App {
  // Read every secret before opening a pool, so a missing one leaves nothing behind.
  const vault = vaultFromEnv();
  const connect = profileClientFactory();
  const db = createDatabase(requireEnv("DATABASE_URL"));
  // Fakes work only with a stub on this machine. A real person gets the tools that really work.
  const env = getEnv();
  const composio = composioRuntimeFromEnv(env);
  const providers = isLoopback(env.SENT_API_BASE_URL)
    ? fakeProviders(db)
    : realProviders(env, { db, vault, composio });
  return {
    vault,
    sentFor: profileClients({ db, vault }, connect),
    ...(env.SENT_AGENT_TEMPLATE_ID && {
      agentTemplateId: env.SENT_AGENT_TEMPLATE_ID,
    }),
    db,
    providers,
    ...(composio && { composio }),
    tools: toolsFor(providers),
    now: () => new Date(),
    limits: DEFAULT_LIMITS,
  };
}

/** The app, or nothing while this deployment has no database or keys. Pages then say so. */
export function appIfReady(): App | undefined {
  try {
    if (!isAuthConfigured()) return undefined;
    return getApp();
  } catch (error) {
    console.error(error instanceof EnvError ? error.message : "Can't start.");
    return undefined;
  }
}

/** Run a request against the app, or answer 503 while its configuration is incomplete. */
export async function withApp(
  handle: (app: App) => Promise<Response>,
): Promise<Response> {
  let ready: App;
  try {
    ready = getApp();
  } catch (error) {
    // An EnvError names variables and never repeats their values.
    console.error(error instanceof EnvError ? error.message : "Can't start.");
    return Response.json(
      { error: "not_configured" },
      { status: 503, headers: { "cache-control": "no-store" } },
    );
  }
  return handle(ready);
}

/**
 * Best-effort immediate job drain after returning a response on serverless hosts. Safe to call
 * in tests or alongside `dev/worker.ts`: jobs are leased with SKIP LOCKED, and errors never
 * fail the caller.
 */
export function drainAfter(app: App): void {
  try {
    after(async () => {
      try {
        await runDueJobs(app, 20);
      } catch (error) {
        console.error(
          "Background drain:",
          error instanceof Error ? error.name : "error",
        );
      }
    });
  } catch {
    // Outside a Next.js request scope (e.g. direct unit tests).
  }
}
