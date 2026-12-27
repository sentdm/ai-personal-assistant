import { randomBytes } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, inject } from "vitest";
import { createDatabase, type Database } from "@/lib/db/client";
import { appUrl } from "../../dev/postgres";
import { withDatabase } from "./postgres-setup";

export interface TestDatabase {
  readonly db: Database;
  /** Superuser connection, for checking what is really stored. */
  readonly admin: Client;
  readonly url: string;
}

/** A fresh migrated database for this test file, reached the way the app reaches it. */
export function setUpDatabase(): TestDatabase {
  const name = `test_${randomBytes(6).toString("hex")}`;
  const adminUrl = inject("postgresAdminUrl");
  const url = appUrl(withDatabase(adminUrl, name));
  let db: Database;
  let admin: Client;

  const run = async (statement: string) => {
    const client = new Client({ connectionString: adminUrl });
    await client.connect();
    await client.query(statement);
    await client.end();
  };

  beforeAll(async () => {
    await run(`create database ${name} template ${inject("postgresTemplate")}`);
    db = createDatabase(url);
    admin = new Client({ connectionString: withDatabase(adminUrl, name) });
    await admin.connect();
  });
  afterAll(async () => {
    await db?.close();
    await admin?.end();
    await run(`drop database if exists ${name} with (force)`);
  });

  return {
    get db() {
      return db;
    },
    get admin() {
      return admin;
    },
    url,
  };
}
