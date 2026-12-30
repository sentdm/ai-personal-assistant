import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { setUpWorld } from "../support/world";

const world = setUpWorld();

/** Runs 0010 again on a database that still has the old table. */
async function migrate(numberStatus: string) {
  const { admin } = world.database;
  const sql = readFileSync("drizzle/0010_drop_phone_numbers.sql", "utf8");
  await admin.query("begin");
  try {
    await admin.query("create table phone_numbers (status text not null)");
    await admin.query("insert into phone_numbers values ($1)", [numberStatus]);
    for (const statement of sql.split("--> statement-breakpoint"))
      await admin.query(statement);
    const { rows } = await admin.query<{ table: string | null }>(
      `select to_regclass('phone_numbers') as "table"`,
    );
    return rows[0]!.table;
  } finally {
    await admin.query("rollback");
  }
}

it("won't drop the old pool while a tenant still uses the shared profile", async () => {
  const person = await world.addPerson({ name: "Maya" });
  expect(await migrate("cooling")).toBeNull();
  for (const held of ["reserved", "assigned"])
    await expect(migrate(held)).rejects.toThrow(/Tear down the tenants/);

  await world.database.admin.query(
    "delete from sender_profiles where sent_profile_id = $1",
    [person.accountId],
  );
  await expect(migrate("cooling")).rejects.toThrow(/Tear down the tenants/);
});
