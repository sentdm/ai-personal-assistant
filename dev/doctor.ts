/**
 * Diagnostic check for local and production readiness (`npm run doctor`).
 *
 * Offline by default: validates environment variables, Postgres availability,
 * and configuration safety without printing secrets or making network calls.
 * Pass `--check-sent` to test Sent API auth safely with `"sandbox": true` and
 * verify `APP_BASE_URL` reachability.
 */
import { spawnSync } from "node:child_process";
import { EnvError, isLoopback, parseEnv, type Env } from "@/lib/env";

type Level = "PASS" | "WARN" | "FAIL";

const results: { level: Level; label: string; detail: string }[] = [];

function record(level: Level, label: string, detail: string) {
  results.push({ level, label, detail });
  console.log(`[${level}] ${label}: ${detail}`);
}

function checkNodeVersion() {
  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
  if (major > 22 || (major === 22 && minor >= 12)) {
    record("PASS", "Node.js", `v${process.versions.node} (>= 22.12.0)`);
  } else {
    record(
      "FAIL",
      "Node.js",
      `v${process.versions.node} found; install Node.js 22.12+ (see .nvmrc).`,
    );
  }
}

function checkPostgresTools(env?: Env) {
  const probe = spawnSync("which", ["initdb"], { encoding: "utf8" });
  const pgBin = process.env.PG_BIN;
  if (probe.status === 0 || pgBin) {
    record(
      "PASS",
      "Local Postgres",
      pgBin ? `PG_BIN=${pgBin}` : probe.stdout.trim(),
    );
  } else if (env?.DATABASE_URL) {
    record(
      "WARN",
      "Local Postgres",
      "initdb not in PATH (DATABASE_URL is set, so production DB works; set PG_BIN to run `npm run demo` or DB tests).",
    );
  } else {
    record(
      "WARN",
      "Local Postgres",
      "initdb not in PATH and DATABASE_URL unset. Install Postgres 16/17 (e.g. `brew install postgresql@17`) or set PG_BIN.",
    );
  }
}

function checkEnv(): Env | undefined {
  try {
    const env = parseEnv(process.env);
    record("PASS", "Environment schema", "All set variables are valid.");

    if (env.SENT_SANDBOX_MODE) {
      record(
        "PASS",
        "Sandbox mode",
        'SENT_SANDBOX_MODE=true (POST /v3/messages defaults to JSON boolean "sandbox": true).',
      );
    } else {
      record(
        "WARN",
        "Sandbox mode",
        "SENT_SANDBOX_MODE=false (message sends run live and consume credits).",
      );
    }

    if (!env.SENT_LIVE_CALLS_ENABLED) {
      record(
        "PASS",
        "Live Agents guard",
        "SENT_LIVE_CALLS_ENABLED=false (Sent Agents endpoints blocked until explicitly enabled).",
      );
    } else {
      record(
        "WARN",
        "Live Agents guard",
        "SENT_LIVE_CALLS_ENABLED=true (real Sent Agents API calls are enabled).",
      );
    }

    if (env.SENT_DM_API_KEY) {
      const prefix = env.SENT_DM_API_KEY.startsWith("sk_test_")
        ? "sk_test_*"
        : env.SENT_DM_API_KEY.startsWith("sk_live_")
          ? "sk_live_*"
          : "configured";
      record("PASS", "SENT_DM_API_KEY", `Set (${prefix}).`);
    } else {
      record(
        "WARN",
        "SENT_DM_API_KEY",
        "Unset. Only `--check-sent` and the live test scripts need it (a test Sender Profile's key from https://app.sent.dm).",
      );
    }

    if (env.SENT_AGENT_TEMPLATE_ID) {
      record("PASS", "SENT_AGENT_TEMPLATE_ID", "Set.");
    } else {
      record(
        "WARN",
        "SENT_AGENT_TEMPLATE_ID",
        "Unset. Signup answers 503 on a live app until it is set (see scripts/phase4/README.md).",
      );
    }

    // It can delete every Sender Profile, so only an operator's own machine may hold it.
    if (env.SENT_ORG_API_KEY) {
      record(
        process.env.VERCEL ? "FAIL" : "WARN",
        "SENT_ORG_API_KEY",
        "Set. The pool scripts need it on your own machine. Never set it on the server.",
      );
    }

    if (env.APP_BASE_URL) {
      if (isLoopback(env.APP_BASE_URL)) {
        record(
          "FAIL",
          "APP_BASE_URL",
          "Loopback URL rejected by Sent webhooks. Use an HTTPS tunnel (`ngrok http 3000`) or production domain.",
        );
      } else {
        record("PASS", "APP_BASE_URL", env.APP_BASE_URL);
      }
    } else {
      record(
        "WARN",
        "APP_BASE_URL",
        "Unset. Required for live webhooks/MCP (`ngrok http 3000` locally or production HTTPS origin).",
      );
    }

    if (env.CREDENTIAL_ENCRYPTION_KEY && env.CREDENTIAL_ENCRYPTION_KEY_ID) {
      record("PASS", "Credential vault", "Encryption key and key ID set.");
    } else {
      record(
        "WARN",
        "Credential vault",
        "Unset. Generate with `openssl rand -base64 32` for `CREDENTIAL_ENCRYPTION_KEY` before running `npm run dev`.",
      );
    }

    const optional = [
      env.COMPOSIO_API_KEY && "Composio (Calendar/Gmail)",
      env.GOOGLE_CLIENT_ID && "Google Calendar (standalone)",
      env.EXA_API_KEY && "Exa web search",
      env.ANTHROPIC_API_KEY && "Anthropic (local chat)",
    ].filter(Boolean);
    record(
      "PASS",
      "Optional providers",
      optional.length > 0
        ? optional.join(", ")
        : "None set (optional tools degrade gracefully and stay hidden).",
    );

    return env;
  } catch (error) {
    const message =
      error instanceof EnvError ? error.message : "Failed to parse env.";
    record("FAIL", "Environment schema", message);
    return undefined;
  }
}

async function checkSentSandbox(env: Env) {
  if (!env.SENT_DM_API_KEY) {
    record(
      "FAIL",
      "Sent API auth",
      "Cannot run --check-sent without SENT_DM_API_KEY.",
    );
    return;
  }
  const url = new URL("/v3/channels", env.SENT_API_BASE_URL);
  try {
    const response = await fetch(url, {
      method: "GET",
      headers: {
        accept: "application/json",
        "x-api-key": env.SENT_DM_API_KEY,
      },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    const requestId = response.headers.get("x-request-id") ?? "unknown";
    if (response.ok) {
      record(
        "PASS",
        "Sent API auth",
        `GET /v3/channels returned ${response.status} (request_id: ${requestId}).`,
      );
    } else {
      record(
        "FAIL",
        "Sent API auth",
        `GET /v3/channels returned ${response.status} (request_id: ${requestId}). Verify SENT_DM_API_KEY at https://app.sent.dm.`,
      );
    }
  } catch (error) {
    record(
      "FAIL",
      "Sent API auth",
      `Request failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (env.APP_BASE_URL) {
    try {
      const health = await fetch(`${env.APP_BASE_URL}/api/health`, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      if (health.ok) {
        record(
          "PASS",
          "Webhook host",
          `${env.APP_BASE_URL}/api/health returned ${health.status}.`,
        );
      } else {
        record(
          "WARN",
          "Webhook host",
          `${env.APP_BASE_URL}/api/health returned ${health.status}. Ensure your app or tunnel is running.`,
        );
      }
    } catch {
      record(
        "WARN",
        "Webhook host",
        `Could not reach ${env.APP_BASE_URL}/api/health. Start the server and tunnel (\`ngrok http 3000\`).`,
      );
    }
  }
}

async function main() {
  const checkSent = process.argv.includes("--check-sent");
  checkNodeVersion();
  const env = checkEnv();
  checkPostgresTools(env);
  if (checkSent && env) {
    await checkSentSandbox(env);
  } else if (!checkSent) {
    console.log(
      "\nTip: run `npm run doctor -- --check-sent` to verify SENT_DM_API_KEY and APP_BASE_URL reachability.",
    );
  }
  const failures = results.filter((r) => r.level === "FAIL").length;
  if (failures > 0) {
    console.error(`\nDoctor found ${failures} failing check(s).`);
    process.exit(1);
  }
  console.log("\nDoctor finished with 0 failures.");
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
