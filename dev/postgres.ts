/**
 * A private Postgres server for tests and local runs, started from the binaries already on
 * this machine. It listens on 127.0.0.1 only and holds fictional data.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Client } from "pg";
import { APP_ROLE } from "@/lib/db/role";

function binaries(): string {
  const candidates = [
    process.env.PG_BIN,
    "/opt/homebrew/opt/postgresql@17/bin",
    "/opt/homebrew/opt/postgresql@16/bin",
    "/usr/lib/postgresql/17/bin",
    "/usr/lib/postgresql/16/bin",
  ];
  const found = candidates.find(
    (dir) => dir && existsSync(join(dir, "initdb")),
  );
  if (!found)
    throw new Error(
      "Postgres 16 or 17 is needed. Install it, set PG_BIN to its bin folder, or set TEST_DATABASE_URL.",
    );
  return found;
}

export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

export interface LocalPostgres {
  /** Superuser URL for one database. */
  adminUrl(database?: string): string;
  stop(): Promise<void>;
}

export async function startPostgres(): Promise<LocalPostgres> {
  const bin = binaries();
  const directory = mkdtempSync(join(tmpdir(), "instinct-pg-"));
  const data = join(directory, "data");
  const env = { ...process.env, LC_ALL: "C" };
  execFileSync(
    join(bin, "initdb"),
    ["-D", data, "-U", "postgres", "-A", "trust", "-E", "UTF8", "--no-sync"],
    { stdio: "ignore", env },
  );

  const port = await freePort();
  const server = spawn(
    join(bin, "postgres"),
    [
      ...["-D", data, "-p", String(port), "-k", ""],
      ...["-c", "listen_addresses=127.0.0.1", "-c", "max_connections=200"],
      // The data is thrown away, so don't wait for the disk.
      ...["-c", "fsync=off", "-c", "synchronous_commit=off"],
      ...["-c", "full_page_writes=off"],
    ],
    { stdio: "ignore", env },
  );
  const exited = new Promise<void>((resolve) =>
    server.once("exit", () => resolve()),
  );
  const adminUrl = (database = "postgres") =>
    `postgres://postgres@127.0.0.1:${port}/${database}`;

  const stop = async () => {
    // SIGINT is a fast shutdown: it drops open connections and leaves no lock behind.
    if (server.exitCode === null) server.kill("SIGINT");
    await exited;
    rmSync(directory, { recursive: true, force: true });
  };

  for (let attempt = 0; ; attempt++) {
    const client = new Client({ connectionString: adminUrl() });
    try {
      await client.connect();
      await client.end();
      return { adminUrl, stop };
    } catch (error) {
      if (attempt >= 100 || server.exitCode !== null) {
        await stop();
        throw new Error("Postgres did not start.", { cause: error });
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

/** Applies every migration in drizzle/. Needs a role that may create tables and roles. */
export async function migrateDatabase(url: string): Promise<void> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    await migrate(drizzle(client), { migrationsFolder: "drizzle" });
  } finally {
    await client.end();
  }
}

/** The same database, reached as the restricted role the app uses. */
export function appUrl(url: string): string {
  const app = new URL(url);
  app.username = APP_ROLE;
  app.password = "";
  return app.toString();
}
