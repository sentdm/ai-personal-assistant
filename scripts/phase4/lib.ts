/** Shared by the pool commands. They need the organization's admin key, so never run them on the server. */
import { createDatabase } from "@/lib/db/client";
import { getEnv, requireEnv } from "@/lib/env";
import {
  createOrganizationClient,
  profileClientFactory,
} from "@/lib/sent/client";
import { vaultFromEnv } from "@/lib/vault";
import { reasonFor } from "../errors";
import type { Operator, PoolConfig } from "./pool";

/** Runs a command against the real account and database. */
export async function withOperator(
  work: (op: Operator, config: PoolConfig) => Promise<void>,
): Promise<void> {
  let db: Operator["db"] | undefined;
  try {
    const org = createOrganizationClient();
    const connect = profileClientFactory();
    const vault = vaultFromEnv();
    db = createDatabase(requireEnv("DATABASE_URL"));
    const env = getEnv();
    await work(
      {
        ...{ db, vault, org, connect },
        now: () => new Date(),
        wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        log: (line) => console.log(line),
        protectedNumbers: env.SENT_PROTECTED_NUMBERS ?? [],
      },
      {
        campaignId: env.SENT_CAMPAIGN_ID,
        templateId: env.SENT_AGENT_TEMPLATE_ID,
      },
    );
  } catch (error) {
    console.error(reasonFor(error));
    process.exitCode = 1;
  } finally {
    await db?.close();
  }
}
