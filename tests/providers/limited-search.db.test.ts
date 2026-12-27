import { expect, it } from "vitest";
import { limitedSearch } from "@/lib/providers/limited-search";
import { SearchRefusedError, type PaidSearch } from "@/lib/providers/search";
import { setUpDatabase } from "../support/database";

const database = setUpDatabase();
const { signal } = new AbortController();
let services = 0;

/** A new service each time, so tests don't share a budget. */
function searching(
  search: PaidSearch["search"],
  options: { cap?: number; now?: () => Date } = {},
) {
  const name = `service-${services++}`;
  const { cap = 0.03, now = () => new Date("2026-12-29T00:00:00Z") } = options;
  return {
    provider: limitedSearch(
      { name, maxCostUsd: 0.01, search },
      { db: database.db, monthlyCapUsd: cap, timeoutMs: 50, now },
    ),
    spent: async () =>
      (
        await database.admin.query<{ month: string; micros: string }>(
          "select month, micros from provider_spend where provider = $1 order by month",
          [name],
        )
      ).rows.map((r) => [r.month, Number(r.micros)]),
  };
}
const costing = (costUsd: number) => async () => ({ hits: [], costUsd });

it("counts what a search really cost", async () => {
  const { provider, spent } = searching(costing(0.007));
  await provider.search("x", signal);
  await provider.search("x", signal);
  expect(await spent()).toEqual([["2026-12", 14_000]]);
});

it("stops at the cap even when searches run at once", async () => {
  let ran = 0;
  const { provider, spent } = searching(async () => {
    ran += 1;
    return { hits: [], costUsd: 0.01 };
  });
  const results = await Promise.allSettled(
    Array.from({ length: 10 }, () => provider.search("x", signal)),
  );
  expect(ran).toBe(3);
  const refused = results.filter((r) => r.status === "rejected");
  expect(refused).toHaveLength(7);
  expect(String(refused[0]!.reason)).toMatch(/this month's budget/);
  expect(await spent()).toEqual([["2026-12", 30_000]]);
});

it("starts again the next month", async () => {
  let month = "2026-12";
  const { provider, spent } = searching(costing(0.01), {
    cap: 0.01,
    now: () => new Date(`${month}-15T00:00:00Z`),
  });
  await provider.search("x", signal);
  await expect(provider.search("x", signal)).rejects.toThrow(/budget/);
  month = "2027-01";
  await provider.search("x", signal);
  expect((await spent()).map(([m]) => m)).toEqual(["2026-12", "2027-01"]);
});

it("doesn't search at all when one search could pass the cap", async () => {
  const { provider, spent } = searching(costing(0), { cap: 0 });
  await expect(provider.search("x", signal)).rejects.toThrow(/budget/);
  expect(await spent()).toEqual([]);
});

it("gives the money back after a refusal, and not after anything unclear", async () => {
  const refused = searching(async () => {
    throw new SearchRefusedError("Exa", 429);
  });
  await expect(refused.provider.search("x", signal)).rejects.toThrow();
  expect(await refused.spent()).toEqual([["2026-12", 0]]);

  const unclear = searching(async () => {
    throw new Error("socket hang up");
  });
  await expect(unclear.provider.search("x", signal)).rejects.toThrow();
  expect(await unclear.spent()).toEqual([["2026-12", 10_000]]);
});

it("gives up on a service that never answers, and still counts it", async () => {
  const { provider, spent } = searching(() => new Promise(() => {}));
  await expect(provider.search("x", signal)).rejects.toThrow(/too long/);
  expect(await spent()).toEqual([["2026-12", 10_000]]);
});
