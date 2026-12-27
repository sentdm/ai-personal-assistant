import "server-only";
import { timingSafeEqual } from "node:crypto";
import type { App } from "@/lib/app";
import { getEnv } from "@/lib/env";
import { readOpsSummary } from "@/lib/ops/alerts";
import { runDueJobs } from "./run";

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

/** Runs due background jobs for Vercel Cron or an external scheduler. */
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
  const ops = await readOpsSummary(app.db, app.now());
  return Response.json(
    { ok: true, ran, ops },
    { status: 200, headers: NO_STORE },
  );
}
