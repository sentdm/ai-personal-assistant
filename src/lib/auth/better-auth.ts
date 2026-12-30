import "server-only";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { nextCookies } from "better-auth/next-js";
import { phoneNumber } from "better-auth/plugins/phone-number";
import type { Database } from "@/lib/db/client";
import {
  authAccount,
  authSession,
  authUser,
  authVerification,
} from "@/lib/db/schema";
import { getEnv, requireEnv } from "@/lib/env";

function createAuth(db: Database, secret: string, baseURL?: string) {
  return betterAuth({
    secret,
    ...(baseURL && { baseURL }),
    database: drizzleAdapter(db.drizzle, {
      provider: "pg",
      schema: {
        user: authUser,
        session: authSession,
        account: authAccount,
        verification: authVerification,
      },
    }),
    emailAndPassword: { enabled: true },
    // Its default logger also prints the error, and a failed query's error holds email addresses.
    logger: {
      log: (level, message) =>
        console[level === "error" ? "error" : "warn"](
          `Better Auth: ${message || "error"}`,
        ),
    },
    plugins: [
      phoneNumber({
        // Never send OTP via POST /v3/messages on a user's active agent number (L5 proved that
        // triggers conversation.human_send handoff and ends the agent instance). Wire a
        // dedicated non-agent OTP transport here before enabling SMS OTP login.
        sendOTP: async () => {
          throw new Error(
            "SMS OTP transport is not configured; use email and password sign-in.",
          );
        },
      }),
      nextCookies(),
    ],
  });
}

export type BetterAuthInstance = ReturnType<typeof createAuth>;

const instances = new WeakMap<Database, BetterAuthInstance>();

/**
 * Self-hosted Better Auth instance backed by our Drizzle Postgres pool (`instinct_app`).
 * Fails closed when `BETTER_AUTH_SECRET` is not configured.
 */
export function getAuth(
  db: Database,
  options?: { secret?: string; baseURL?: string },
): BetterAuthInstance {
  const existing = instances.get(db);
  if (existing && !options?.secret) return existing;
  const env = getEnv();
  const secret = options?.secret ?? requireEnv("BETTER_AUTH_SECRET", env);
  const baseURL = options?.baseURL ?? env.APP_BASE_URL;
  const auth = createAuth(db, secret, baseURL);
  if (!options?.secret) instances.set(db, auth);
  return auth;
}

export function isAuthConfigured(): boolean {
  return Boolean(getEnv().BETTER_AUTH_SECRET);
}
