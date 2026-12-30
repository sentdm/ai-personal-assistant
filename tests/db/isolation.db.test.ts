import { inspect } from "node:util";
import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { createDatabase } from "@/lib/db/client";
import {
  auditLog,
  memories,
  tenants,
  users,
  workspaces,
} from "@/lib/db/schema";
import { setUpDatabase } from "../support/database";

const database = setUpDatabase();
let maya: string;
let sam: string;

/** These find the tenant or hand out Sender Profiles, so they can't be behind RLS. */
const ROUTING_TABLES = [
  "agents",
  "file_links",
  "jobs",
  "provisions",
  "sender_profiles",
];

beforeAll(async () => {
  [maya, sam] = await database.db.system(async (tx) => {
    const [workspace] = await tx
      .insert(workspaces)
      .values({ name: "Test" })
      .returning();
    const people = await tx
      .insert(users)
      .values([
        { name: "Maya", phone: "+12125550101" },
        { name: "Sam", phone: "+12125550102" },
      ])
      .returning();
    const rows = await tx
      .insert(tenants)
      .values(people.map((p) => ({ userId: p.id, workspaceId: workspace!.id })))
      .returning();
    return rows.map((r) => r.id) as [string, string];
  });
  for (const [tenantId, text] of [
    [maya, "Maya's memory"],
    [sam, "Sam's memory"],
  ] as const)
    await database.db.tenant(tenantId, (tx) =>
      tx.insert(memories).values({ tenantId, kind: "fact", text }),
    );
});

describe("row-level security", () => {
  it("covers every table with a tenant_id, for the owner too", async () => {
    const { rows } = await database.admin.query<{
      name: string;
      enabled: boolean;
      forced: boolean;
      policies: string;
    }>(`
      select c.relname as name, c.relrowsecurity as enabled, c.relforcerowsecurity as forced,
             (select count(*) from pg_policy p where p.polrelid = c.oid) as policies
      from pg_class c
      join pg_attribute a on a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped
      where c.relkind = 'r' and c.relnamespace = 'public'::regnamespace`);
    const covered = rows.filter((r) => !ROUTING_TABLES.includes(r.name));
    expect(covered.length).toBeGreaterThanOrEqual(10);
    for (const row of covered)
      expect(row).toEqual({
        name: row.name,
        enabled: true,
        forced: true,
        policies: "1",
      });
  });

  it("shows each tenant only its own rows, even without a filter", async () => {
    const read = (tenantId: string) =>
      database.db.tenant(tenantId, (tx) => tx.select().from(memories));
    expect((await read(maya)).map((m) => m.text)).toEqual(["Maya's memory"]);
    expect((await read(sam)).map((m) => m.text)).toEqual(["Sam's memory"]);
  });

  it("shows nothing when no tenant is set, including after one was", async () => {
    for (let i = 0; i < 12; i++) {
      await database.db.tenant(maya, (tx) => tx.select().from(memories));
      expect(
        await database.db.system((tx) => tx.select().from(memories)),
      ).toEqual([]);
    }
  });

  it("refuses to write a row for another tenant", async () => {
    await expect(
      database.db.tenant(maya, (tx) =>
        tx.insert(memories).values({ tenantId: sam, kind: "fact", text: "x" }),
      ),
    ).rejects.toThrow();
    const moved = await database.db.tenant(maya, (tx) =>
      tx
        .update(memories)
        .set({ text: "changed" })
        .where(sql`tenant_id = ${sam}`)
        .returning(),
    );
    expect(moved).toEqual([]);
  });

  it("lets the app add audit rows but not change them", async () => {
    await database.db.tenant(maya, (tx) =>
      tx
        .insert(auditLog)
        .values({ tenantId: maya, event: "test", outcome: "ok" }),
    );
    await expect(
      database.db.tenant(maya, (tx) => tx.delete(auditLog)),
    ).rejects.toThrow();
  });

  it("refuses to run as a role the policies don't apply to", async () => {
    const url = new URL(database.url);
    url.username = "postgres";
    const unsafe = createDatabase(url.toString());
    await expect(unsafe.system(async () => 1)).rejects.toThrow(/row-level/);
    await unsafe.close();
  });

  it("needs a tenant ID to open a tenant transaction", () => {
    expect(() => database.db.tenant("", async () => 1)).toThrow(TypeError);
  });
});

it("survives losing a connection in the middle of a transaction", async () => {
  const { db, admin } = database;
  const lost = db.system(async (tx) => {
    const { rows } = await tx.execute<{ pid: number }>(
      sql`select pg_backend_pid() as pid`,
    );
    await admin.query("select pg_terminate_backend($1)", [rows[0]!.pid]);
    // Without a listener, the error arrives here and ends the process.
    await new Promise((done) => setTimeout(done, 50));
    await tx.execute(sql`select 1`);
  });
  await expect(lost).rejects.toThrow();
  const { rows } = await db.system((tx) => tx.execute(sql`select 1 as ok`));
  expect(rows).toEqual([{ ok: 1 }]);
});

it("leaves the values out of a failed query's error", async () => {
  const failed = await database.db
    .system((tx) =>
      tx.insert(users).values({ name: "Another Maya", phone: "+12125550101" }),
    )
    .catch((error: unknown) => error);
  expect(failed).toMatchObject({ name: "QueryError", code: "23505" });
  expect(inspect(failed, { depth: null })).not.toMatch(/2125550101|Another/);
});
