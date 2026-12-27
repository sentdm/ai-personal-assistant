import { describe, expect, it } from "vitest";
import { nextCron, parseCron } from "@/lib/instinct";

const next = (expr: string, from: string, zone = "America/New_York") =>
  nextCron(parseCron(expr), new Date(from), zone)?.toISOString();

describe("cron", () => {
  it("finds the next run in the given zone", () => {
    expect(next("0 8 * * *", "2026-12-29T15:00:00Z")).toBe(
      "2026-12-30T13:00:00.000Z",
    );
    expect(next("0 8 * * 1-5", "2027-01-01T15:00:00Z")).toBe(
      "2027-01-04T13:00:00.000Z",
    );
    expect(next("*/15 * * * *", "2026-12-29T15:00:00Z")).toBe(
      "2026-12-29T15:15:00.000Z",
    );
    expect(next("30 9 1 jan *", "2026-12-29T15:00:00Z", "UTC")).toBe(
      "2027-01-01T09:30:00.000Z",
    );
    expect(next("0 9 * * sun", "2026-12-29T15:00:00Z", "UTC")).toBe(
      next("0 9 * * 7", "2026-12-29T15:00:00Z", "UTC"),
    );
  });

  it("keeps the local hour when clocks change", () => {
    expect(next("0 8 * * *", "2026-03-07T14:00:00Z")).toBe(
      "2026-03-08T12:00:00.000Z",
    );
    expect(next("0 8 * * *", "2026-10-31T13:00:00Z")).toBe(
      "2026-11-01T13:00:00.000Z",
    );
  });

  it("matches either day field when both are set", () => {
    expect(next("0 0 13 * fri", "2026-12-29T00:00:00Z", "UTC")).toBe(
      "2027-01-01T00:00:00.000Z",
    );
  });

  it("gives up on a date that never comes", () => {
    expect(next("0 0 30 2 *", "2026-12-29T00:00:00Z", "UTC")).toBeUndefined();
  });

  it.each([
    "",
    "* * * *",
    "60 * * * *",
    "* * * * 8",
    "a * * * *",
    "*/0 * * * *",
  ])("rejects %j", (expr) => expect(() => parseCron(expr)).toThrow(/^cron:/));

  it("rejects an unknown zone", () => {
    expect(() =>
      next("0 8 * * *", "2026-12-29T15:00:00Z", "Mars/Base"),
    ).toThrow("Unknown time zone");
  });
});
