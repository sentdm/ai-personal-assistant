import { readdirSync, readFileSync } from "node:fs";
import { generateDrizzleJson, generateMigration } from "drizzle-kit/api";
import { expect, it } from "vitest";
import * as schema from "@/lib/db/schema";

it("the migrations match the schema", async () => {
  const latest = readdirSync("drizzle/meta")
    .filter((f) => f.endsWith("_snapshot.json"))
    .sort()
    .at(-1)!;
  const migrated = JSON.parse(
    readFileSync(`drizzle/meta/${latest}`, "utf8"),
  ) as Parameters<typeof generateMigration>[0];
  // Anything listed here needs `npm run db:generate`.
  expect(
    await generateMigration(migrated, generateDrizzleJson(schema)),
  ).toEqual([]);
});
