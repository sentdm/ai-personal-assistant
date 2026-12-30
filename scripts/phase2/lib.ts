/** Shared by the phase 2 commands. */
import type { App } from "@/lib/app";
import { getApp } from "@/lib/server";
import { reasonFor } from "../errors";

/** Runs a command against the real app. */
export async function withLiveApp(
  work: (app: App) => Promise<void>,
): Promise<void> {
  let app: App | undefined;
  try {
    app = getApp();
    await work(app);
  } catch (error) {
    console.error(reasonFor(error));
    process.exitCode = 1;
  } finally {
    await app?.db.close();
  }
}

/** The flag has to be typed each time, so no command goes live by accident. */
export function requireFlag(flag: string, what: string): void {
  if (!process.argv.includes(flag))
    throw new Error(`This ${what}. Add ${flag} if you mean it.`);
}
