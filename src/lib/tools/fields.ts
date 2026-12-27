import "server-only";
import { z } from "zod";

function isReal(text: string): boolean {
  // Date rolls February 30 over to March, so compare what comes back.
  const parsed = new Date(text.length === 10 ? text : `${text}:00Z`);
  return (
    !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(text)
  );
}

export const localTime = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, "must be like 2026-12-29T15:00")
  .refine(isReal, "is not a real time")
  .describe("The owner's local time, like 2026-12-29T15:00. No time zone.");

export const localDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "must be like 2026-12-29")
  .refine(isReal, "is not a real day");

export const emailAddress = z.email().max(200);
