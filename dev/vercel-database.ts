/**
 * Runs before each build on Vercel, so a one-click deploy needs no database steps by hand. It
 * brings a production database up to date and lets the app sign in as its restricted role.
 */
import { pathToFileURL } from "node:url";
import { Client } from "pg";
import { APP_ROLE } from "@/lib/db/role";
import { parseEnv } from "@/lib/env";
import { migrateDatabase } from "./postgres";

/** Two builds at once must not both migrate. Any fixed number works. */
const LOCK = 7_355_608;

export async function prepareDatabase(
  source: Record<string, string | undefined>,
): Promise<string> {
  if (source.VERCEL_ENV !== "production")
    return "Not a production build, so the database stays as it is.";
  const env = parseEnv(source);
  const { DATABASE_URL, DATABASE_MIGRATION_URL } = env;
  if (
    !DATABASE_URL ||
    !DATABASE_MIGRATION_URL ||
    !env.CREDENTIAL_ENCRYPTION_KEY
  )
    return "No database is set up, so accounts stay off. The demo doesn't need one.";

  const client = new Client({ connectionString: DATABASE_MIGRATION_URL });
  await client.connect();
  try {
    await client.query("select pg_advisory_lock($1)", [LOCK]);
    await migrateDatabase(DATABASE_MIGRATION_URL);
    const { username, password } = new URL(DATABASE_URL);
    // Someone who gave the role a password of their own keeps it.
    if (username === APP_ROLE && DATABASE_URL !== source.DATABASE_URL?.trim())
      await client.query(
        `alter role ${APP_ROLE} with password ${client.escapeLiteral(decodeURIComponent(password))}`,
      );
  } finally {
    await client.end();
  }
  return "The database is up to date.";
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
  prepareDatabase(process.env).then(
    (done) => console.log(done),
    (error: unknown) => {
      // Never the whole error: a failed statement's text would hold the password.
      const code = (error as { code?: string } | null)?.code;
      console.error(
        `The database could not be prepared: ${error instanceof Error ? error.name : "error"}${code ? ` ${code}` : ""}.`,
      );
      process.exit(1);
    },
  );
