import { describe, expect, it } from "vitest";
import {
  addDays,
  formatSpan,
  formatTime,
  fromLocal,
  localDay,
} from "@/lib/time";

const NY = "America/New_York";
const at = (text: string, zone = NY) => fromLocal(text, zone).toISOString();

describe("fromLocal", () => {
  it("reads a clock time in the owner's zone", () => {
    expect(at("2026-12-29T15:00")).toBe("2026-12-29T20:00:00.000Z");
    expect(at("2026-07-01T15:00")).toBe("2026-07-01T19:00:00.000Z");
    expect(at("2026-07-01T00:15", "Asia/Kathmandu")).toBe(
      "2026-06-30T18:30:00.000Z",
    );
    expect(at("2026-07-01T23:30", "Pacific/Auckland")).toBe(
      "2026-07-01T11:30:00.000Z",
    );
    expect(at("2026-07-01T09:00", "UTC")).toBe("2026-07-01T09:00:00.000Z");
  });

  it("handles the days clocks change", () => {
    // Forward on March 8, 2026 at 2:00, back on November 1 at 2:00.
    expect(at("2026-03-08T01:59")).toBe("2026-03-08T06:59:00.000Z");
    expect(at("2026-03-08T03:00")).toBe("2026-03-08T07:00:00.000Z");
    expect(at("2026-11-01T00:30")).toBe("2026-11-01T04:30:00.000Z");
    expect(at("2026-11-01T03:00")).toBe("2026-11-01T08:00:00.000Z");
    // 2:30 never happens, so it becomes 3:30. 1:30 happens twice, and the first one counts.
    expect(at("2026-03-08T02:30")).toBe("2026-03-08T07:30:00.000Z");
    expect(at("2026-11-01T01:30")).toBe("2026-11-01T05:30:00.000Z");
  });

  it("round-trips every hour of a year", () => {
    for (const zone of [NY, "Europe/London", "Australia/Lord_Howe"])
      for (let hour = 0; hour < 24 * 365; hour += 5) {
        const when = new Date(Date.UTC(2026, 0, 1, hour));
        const wall = new Intl.DateTimeFormat("sv-SE", {
          timeZone: zone,
          dateStyle: "short",
          timeStyle: "short",
        })
          .format(when)
          .replace(" ", "T");
        const back = fromLocal(wall, zone);
        // Only the repeated hour may come back as its earlier twin.
        const gap = when.getTime() - back.getTime();
        expect([0, 30 * 60_000, 60 * 60_000], `${zone} ${wall}`).toContain(gap);
      }
  });
});

it("writes times the way a person would", () => {
  const start = fromLocal("2026-12-29T15:00", NY);
  expect(formatTime(start, NY)).toBe("Tue, Dec 29, 3:00 PM");
  expect(formatSpan(start, fromLocal("2026-12-29T16:30", NY), NY)).toBe(
    "Tue, Dec 29, 3:00 PM to 4:30 PM",
  );
  expect(formatSpan(start, fromLocal("2026-12-30T01:00", NY), NY)).toBe(
    "Tue, Dec 29, 3:00 PM to Wed, Dec 30, 1:00 AM",
  );
  expect(localDay(new Date("2026-12-30T02:00:00Z"), NY)).toBe("2026-12-29");
  expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
});
