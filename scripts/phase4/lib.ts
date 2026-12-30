/** Shared by the operator commands. Most need the organization's admin key, so never run them on the server. */
import { createDatabase } from "@/lib/db/client";
import { getEnv, requireEnv } from "@/lib/env";
import {
  createOrganizationClient,
  profileClientFactory,
} from "@/lib/sent/client";
import { vaultFromEnv } from "@/lib/vault";
import { reasonFor } from "../errors";
import type { Operator, PoolConfig } from "./pool";

/** Runs a command that acts only as the tenants' own profiles, each with its own key. */
export async function withProfiles(
  work: (
    op: Pick<Operator, "db" | "vault" | "connect" | "now">,
  ) => Promise<void>,
): Promise<void> {
  let db: Operator["db"] | undefined;
  try {
    const connect = profileClientFactory();
    const vault = vaultFromEnv();
    db = createDatabase(requireEnv("DATABASE_URL"));
    await work({ db, vault, connect, now: () => new Date() });
  } catch (error) {
    console.error(reasonFor(error));
    process.exitCode = 1;
  } finally {
    await db?.close();
  }
}

/** Runs a command against the real account and database, with the organization's admin key. */
export async function withOperator(
  work: (op: Operator, config: PoolConfig) => Promise<void>,
): Promise<void> {
  await withProfiles(async (profiles) => {
    const env = getEnv();
    await work(
      {
        ...{ ...profiles, org: createOrganizationClient() },
        log: (line) => console.log(line),
        protectedNumbers: env.SENT_PROTECTED_NUMBERS ?? [],
      },
      {
        campaignId: env.SENT_CAMPAIGN_ID,
        templateId: env.SENT_AGENT_TEMPLATE_ID,
      },
    );
  });
}
