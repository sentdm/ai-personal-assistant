/**
 * Run queued jobs until stopped: ending conversations, approved actions, reminders. Once a minute
 * it also checks on Sender Profiles that wait for a number, as the scheduled route does.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { runDueJobs } from "@/lib/jobs/run";
import { checkWaitingProfiles } from "@/lib/provisioning/profile-pool";
import { getApp } from "@/lib/server";

const IDLE_MS = 500;
const POOL_EVERY_MS = 60_000;

async function main(): Promise<void> {
  const stop = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => stop.abort());

  const app = getApp();
  console.log("Worker started.");
  let checkPoolAt = 0;
  while (!stop.signal.aborted) {
    try {
      if (Date.now() >= checkPoolAt) {
        checkPoolAt = Date.now() + POOL_EVERY_MS;
        await checkWaitingProfiles(app, { limit: 10 });
      }
      if ((await runDueJobs(app)) > 0) continue;
    } catch (error) {
      // Usually a database that is briefly away. Names only: a message can quote a query.
      console.error("Worker:", error instanceof Error ? error.name : "error");
    }
    await sleep(IDLE_MS, undefined, { signal: stop.signal }).catch(() => {});
  }
  await app.db.close();
  console.log("Worker stopped.");
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
