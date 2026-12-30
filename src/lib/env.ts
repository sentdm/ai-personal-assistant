import "server-only";
import { z } from "zod";
import { asAppRole } from "@/lib/db/role";

const SENT_API_ORIGIN = "https://api.sent.dm";
const COMPOSIO_API_ORIGIN = "https://backend.composio.dev";
const LOOPBACK = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d{1,5}$/;

/** A Sent stub on this machine. Nothing sent there can reach a real person. */
export function isLoopback(origin: string): boolean {
  return LOOPBACK.test(origin);
}

const phone = z
  .string()
  .regex(/^\+[1-9]\d{7,14}$/, "must be E.164, such as +14155550100");

const csv = (item: z.ZodType<string, string>) =>
  z
    .string()
    .transform((v) =>
      v
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean),
    )
    .pipe(z.array(item).min(1));

/** 32 random bytes, base64 encoded. */
const encryptionKey = z.string().refine((value) => {
  const bytes = Buffer.from(value, "base64");
  return bytes.length === 32 && bytes.toString("base64") === value;
}, "must be 32 bytes, base64 encoded");

const envSchema = z
  .object({
    /** Public HTTPS origin of this app. Sent calls the MCP and webhook routes on it. */
    APP_BASE_URL: z
      .url()
      .refine(
        (v) => v.startsWith("https://") || isLoopback(v),
        "must be HTTPS, or this machine with the local stub",
      )
      .optional(),
    /** Shared secret for /api/cron/worker. Fail-closed when unset. */
    CRON_SECRET: z.string().min(16).optional(),
    /** Signing secret for self-hosted Better Auth. Fail-closed when unset. */
    BETTER_AUTH_SECRET: z.string().min(32).optional(),
    /** Optional HTTPS webhook URL for privacy-safe structured ops alerts. */
    OPS_ALERT_WEBHOOK_URL: z.url({ protocol: /^https$/ }).optional(),

    /** Only Sent's own origin, or a loopback stub in tests, may receive an API key. */
    SENT_API_BASE_URL: z
      .string()
      .refine(
        (v) => v === SENT_API_ORIGIN || isLoopback(v),
        "must be Sent's origin or a loopback stub",
      )
      .default(SENT_API_ORIGIN),
    /**
     * Default JSON boolean `"sandbox"` flag for sandboxable endpoints (`POST /v3/messages`).
     * Note: `DELETE /v3/webhooks/{id}`, `DELETE /v3/sender-profiles/{id}`, and
     * `POST /v3/channels/whatsapp` ignore sandbox mode and execute live.
     */
    SENT_SANDBOX_MODE: z
      .enum(["true", "false"])
      .default("true")
      .transform((v) => v === "true"),
    /** Sent Agents endpoints have no sandbox, so live calls stay off until enabled. */
    SENT_LIVE_CALLS_ENABLED: z
      .enum(["true", "false"])
      .default("false")
      .transform((v) => v === "true"),
    /** The agent template new agents start from. It must be saved with the organization's key. */
    SENT_AGENT_TEMPLATE_ID: z.uuid().optional(),
    /** Optional Sent v2 webhook signing secret for standalone verification or doctor checks. */
    SENT_DM_WEBHOOK_SECRET: z.string().optional(),

    // Operator scripts only. The server never needs these, so don't set them there.
    /** Organization key with the admin role. It can create and delete every Sender Profile. */
    SENT_ORG_API_KEY: z.string().optional(),
    /** The organization's 10DLC campaign that every Sender Profile inherits. */
    SENT_CAMPAIGN_ID: z.uuid().optional(),
    /** A test Sender Profile's key (`sk_test_*` or `sk_live_*`), for the live test scripts and the doctor. */
    SENT_DM_API_KEY: z.string().optional(),
    SENT_PROFILE_ID: z.uuid().optional(),
    /** Optional comma-separated Sent agent UUIDs that SentClient must never touch. */
    SENT_PROTECTED_AGENT_IDS: csv(z.uuid()).optional(),
    /** Optional comma-separated E.164 phone numbers that must never be assigned or messaged. */
    SENT_PROTECTED_NUMBERS: csv(phone).optional(),

    DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }).optional(),
    /** Only `npm run db:migrate` reads this. */
    DATABASE_MIGRATION_URL: z.url({ protocol: /^postgres(ql)?$/ }).optional(),

    CREDENTIAL_ENCRYPTION_KEY: encryptionKey.optional(),
    CREDENTIAL_ENCRYPTION_KEY_ID: z.string().optional(),

    /** Our Google app. Legacy standalone adapter; prefer Composio in production. */
    GOOGLE_CLIENT_ID: z.string().optional(),
    GOOGLE_CLIENT_SECRET: z.string().optional(),
    /** Server-side Composio integration key and auth configs (Google Calendar + send-only Gmail). */
    COMPOSIO_API_KEY: z.string().optional(),
    COMPOSIO_API_BASE_URL: z
      .string()
      .refine(
        (v) => v === COMPOSIO_API_ORIGIN || isLoopback(v),
        "must be Composio's origin or a loopback stub",
      )
      .default(COMPOSIO_API_ORIGIN),
    COMPOSIO_GOOGLE_CALENDAR_AUTH_CONFIG_ID: z.string().optional(),
    COMPOSIO_GMAIL_AUTH_CONFIG_ID: z.string().optional(),
    /** Web search. The search tool is hidden from the real Sent without it. */
    EXA_API_KEY: z.string().optional(),
    /** For all users together. Searches stop for the rest of the month (UTC) once it is reached. */
    SEARCH_MONTHLY_CAP_USD: z.coerce.number().positive().max(1000).default(10),

    /** Only the local chat uses this. The app never calls a model. */
    ANTHROPIC_API_KEY: z.string().optional(),

    // Live test scripts only. The app never reads these.
    PHASE0_SENDER_NUMBERS: csv(phone).optional(),
    OWNER_PHONE: phone.optional(),
    STRANGER_PHONE: phone.optional(),
  })
  .refine(
    (v) => !v.CREDENTIAL_ENCRYPTION_KEY || v.CREDENTIAL_ENCRYPTION_KEY_ID,
    {
      path: ["CREDENTIAL_ENCRYPTION_KEY_ID"],
      message: "is required with CREDENTIAL_ENCRYPTION_KEY",
    },
  );

export type Env = z.infer<typeof envSchema>;

/** Names what is wrong and never includes a value, so it is safe to log. */
export class EnvError extends Error {
  override readonly name = "EnvError";
}

type Source = Record<string, string | undefined>;

/** Fills in what a one-click deploy doesn't ask for, from what Vercel and Neon set themselves. */
function withVercelDefaults(given: Source): Source {
  const { VERCEL_ENV, VERCEL_PROJECT_PRODUCTION_URL } = given;
  const { CREDENTIAL_ENCRYPTION_KEY, DATABASE_URL_UNPOOLED } = given;
  // `vercel env pull` brings Neon's names to an operator's own machine too.
  if (!VERCEL_ENV && !DATABASE_URL_UNPOOLED) return given;
  const env = { ...given };
  if (CREDENTIAL_ENCRYPTION_KEY) env.CREDENTIAL_ENCRYPTION_KEY_ID ??= "v1";
  // A preview must not register its own address with Sent as if it were the live app.
  if (VERCEL_ENV === "production" && VERCEL_PROJECT_PRODUCTION_URL)
    env.APP_BASE_URL ??= `https://${VERCEL_PROJECT_PRODUCTION_URL}`;
  if (DATABASE_URL_UNPOOLED) {
    env.DATABASE_MIGRATION_URL ??= DATABASE_URL_UNPOOLED;
    if (env.DATABASE_URL && CREDENTIAL_ENCRYPTION_KEY)
      env.DATABASE_URL = asAppRole(
        { url: env.DATABASE_URL, ownerUrl: DATABASE_URL_UNPOOLED },
        CREDENTIAL_ENCRYPTION_KEY,
      );
  }
  return env;
}

export function parseEnv(source: Source): Env {
  // Treat blank and whitespace-only values as unset, the way a copied .env.example has them.
  const present = Object.fromEntries(
    Object.entries(source)
      .map(([key, value]) => [key, value?.trim()] as const)
      .filter(([, value]) => value),
  );
  const result = envSchema.safeParse(withVercelDefaults(present));
  if (result.success) return result.data;
  const problems = result.error.issues.map(
    (i) => `${i.path.join(".") || "env"} ${i.message}`,
  );
  throw new EnvError(`Invalid environment: ${problems.join("; ")}`);
}

let cached: Env | undefined;

/** Parsed on first use, not at import, so `next build` works without secrets. */
export function getEnv(): Env {
  return (cached ??= parseEnv(process.env));
}

/** Read a variable the caller can't work without. */
export function requireEnv<K extends keyof Env>(
  name: K,
  env: Env = getEnv(),
): NonNullable<Env[K]> {
  const value = env[name];
  if (value === undefined || value === null)
    throw new EnvError(`${name} is not set.`);
  return value;
}

/** This deployment's public address, if it has one. A broken setting must not stop the build. */
export function appOrigin(): string | undefined {
  try {
    return getEnv().APP_BASE_URL;
  } catch {
    return undefined;
  }
}
