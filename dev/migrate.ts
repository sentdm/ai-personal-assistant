/** Bring the database in DATABASE_MIGRATION_URL up to date. */
import { requireEnv } from "@/lib/env";
import { migrateDatabase } from "./postgres";

async function main(): Promise<void> {
  await migrateDatabase(requireEnv("DATABASE_MIGRATION_URL"));
  console.log("The database is up to date.");
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
