import "server-only";
import { localParts } from "@/lib/instinct";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** Such as "Tue, Dec 29, 3:00 PM", in the owner's time zone. */
export function formatTime(date: Date, timeZone: string): string {
  return `${formatDay(date, timeZone)}, ${formatClock(date, timeZone)}`;
}

/** Such as "Tue, Dec 29, 3:00 PM to 4:00 PM". */
export function formatSpan(start: Date, end: Date, timeZone: string): string {
  const sameDay = localDay(start, timeZone) === localDay(end, timeZone);
  const until = sameDay
    ? formatClock(end, timeZone)
    : formatTime(end, timeZone);
  return `${formatTime(start, timeZone)} to ${until}`;
}

export function formatDay(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    month: "short",
    day: "numeric",
  }).format(date);
}

export function formatClock(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
}

/** The calendar day in a time zone, as YYYY-MM-DD. */
export function localDay(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

/** YYYY-MM-DD some days later. */
export function addDays(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00Z`) + days * DAY)
    .toISOString()
    .slice(0, 10);
}

/**
 * The moment a clock in `timeZone` shows "2026-12-29T15:00". A time skipped when clocks go
 * forward becomes the same time an hour later, and a repeated one means the first.
 */
export function fromLocal(text: string, timeZone: string): Date {
  const wall = Date.parse(`${text}Z`);
  const offset = (at: number) => {
    const { date, hour, minute } = localParts(new Date(at), timeZone);
    return Date.parse(`${date}T00:00Z`) + (hour * 60 + minute) * MINUTE - at;
  };
  // The zone's offset is one of these two on any day clocks change.
  const [before, after] = [offset(wall - DAY), offset(wall + DAY)];
  const [first, second] = [wall - before, wall - after];
  if (offset(first) === before) return new Date(first);
  return new Date(offset(second) === after ? second : first);
}
