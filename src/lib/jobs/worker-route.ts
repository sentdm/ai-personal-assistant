import "server-only";
import { timingSafeEqual } from "node:crypto";
import type { App } from "@/lib/app";
import { getEnv } from "@/lib/env";
import { readOpsSummary } from "@/lib/ops/alerts";
import {
  checkWaitingProfiles,
  type PoolCheck,
} from "@/lib/provisioning/profile-pool";
import { runDueJobs } from "./run";

/** Two reads each. The next run is a minute away. */
const PROFILES_PER_RUN = 10;
const NO_STORE = { "cache-control": "no-store" };

function authorized(request: Request, secret: string): boolean {
  const header = request.headers.get("authorization") ?? "";
  if (!header.startsWith("Bearer ")) return false;
  const supplied = Buffer.from(header.slice(7));
  const expected = Buffer.from(secret);
  return (
    supplied.length === expected.length && timingSafeEqual(supplied, expected)
  );
}

/** The scheduler drops this route's answer, so the log says why profiles are still waiting. */
function logPool({ ready, waiting }: PoolCheck): void {
  if (ready === 0 && waiting.length === 0) return;
  const why: Record<string, number> = {};
  for (const one of waiting) why[one.why] = (why[one.why] ?? 0) + 1;
  console.log(JSON.stringify({ type: "pool.check", ready, waiting: why }));
}

/** Runs due background jobs and checks on new phone numbers, for Vercel Cron or an external scheduler. */
export async function handleWorkerRequest(
  app: App,
  request: Request,
): Promise<Response> {
  const secret = getEnv().CRON_SECRET;
  if (!secret)
    return Response.json(
      { error: "not_configured" },
      { status: 503, headers: NO_STORE },
    );
  if (!authorized(request, secret))
    return Response.json(
      { error: "unauthorized" },
      { status: 401, headers: NO_STORE },
    );
  const ran = await runDueJobs(app, 100);
  const pool = await checkWaitingProfiles(app, { limit: PROFILES_PER_RUN });
  logPool(pool);
  const ops = await readOpsSummary(app.db, app.now());
  return Response.json(
    {
      ...{ ok: true, ran, ops },
      pool: { ready: pool.ready, waiting: pool.waiting.length },
    },
    { status: 200, headers: NO_STORE },
  );
}
