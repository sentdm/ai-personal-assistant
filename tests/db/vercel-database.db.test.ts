import { sql } from "drizzle-orm";
import { Client } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createDatabase } from "@/lib/db/client";
import { users } from "@/lib/db/schema";
import { parseEnv } from "@/lib/env";
import { startPostgres, type LocalPostgres } from "../../dev/postgres";
import { prepareDatabase } from "../../dev/vercel-database";

const KEY = Buffer.alloc(32, 7).toString("base64");
let postgres: LocalPostgres;
let admin: Client;
/** What Vercel sets once Neon is connected: the owner's address twice, and it bypasses policies. */
let vercel: Record<string, string>;

/** A server of its own, because roles are shared by every database on a server. */
beforeAll(async () => {
  postgres = await startPostgres();
  admin = new Client({ connectionString: postgres.adminUrl() });
  await admin.connect();
  await admin.query(
    "create role neon_owner login createrole createdb bypassrls",
  );
  await admin.query("create database app owner neon_owner");
  // The server trusts everyone at first. From here on, the app's role needs its password.
  const { rows } = await admin.query<{ hba_file: string }>("show hba_file");
  await admin.query(
    `copy (values ('host all instinct_app 127.0.0.1/32 scram-sha-256'), ('host all all 127.0.0.1/32 trust')) to '${rows[0]!.hba_file}'`,
  );
  await admin.query("select pg_reload_conf()");
  const url = postgres.adminUrl("app").replace("postgres@", "neon_owner:pw@");
  vercel = {
    VERCEL_ENV: "production",
    VERCEL_PROJECT_PRODUCTION_URL: "assistant.example",
    DATABASE_URL: url,
    DATABASE_URL_UNPOOLED: url,
    CREDENTIAL_ENCRYPTION_KEY: KEY,
  };
});
afterAll(async () => {
  await admin?.end();
  await postgres?.stop();
});

const people = (url: string) => {
  const db = createDatabase(url);
  return db
    .system((tx) => tx.select({ n: sql<number>`count(*)::int` }).from(users))
    .finally(() => db.close());
};

it("sets up an empty database that the app then reaches as its restricted role", async () => {
  const env = parseEnv(vercel);
  expect(env.APP_BASE_URL).toBe("https://assistant.example");
  expect(new URL(env.DATABASE_URL!).username).toBe("instinct_app");

  await expect(people(env.DATABASE_URL!)).rejects.toThrow();
  expect(await prepareDatabase(vercel)).toMatch(/up to date/);
  expect(await people(env.DATABASE_URL!)).toEqual([{ n: 0 }]);
  // Every production build does this again.
  expect(await prepareDatabase(vercel)).toMatch(/up to date/);
  expect(await people(env.DATABASE_URL!)).toEqual([{ n: 0 }]);
});

it("needs the right password", async () => {
  const other = Buffer.alloc(32, 8).toString("base64");
  const env = parseEnv({ ...vercel, CREDENTIAL_ENCRYPTION_KEY: other });
  await expect(people(env.DATABASE_URL!)).rejects.toThrow("28P01");
});

it("does nothing in a preview or without a database", async () => {
  expect(await prepareDatabase({ ...vercel, VERCEL_ENV: "preview" })).toMatch(
    /stays as it is/,
  );
  expect(await prepareDatabase({ VERCEL_ENV: "production" })).toMatch(
    /accounts stay off/,
  );
});

it("leaves a login alone that someone chose", () => {
  const pool = "postgres://instinct_pool:theirs@db.example/app";
  expect(parseEnv({ ...vercel, DATABASE_URL: pool }).DATABASE_URL).toBe(pool);
  const own = "postgres://instinct_app:mine@db.example/app";
  expect(parseEnv({ ...vercel, DATABASE_URL: own }).DATABASE_URL).toBe(own);
  expect(
    parseEnv({ VERCEL_ENV: "production", DATABASE_URL: own }).DATABASE_URL,
  ).toBe(own);
});
