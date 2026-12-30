import { DrizzleQueryError } from "drizzle-orm/errors";

/** Why a command failed, safe to print. A failed query's own message holds its parameters. */
export function reasonFor(error: unknown): string {
  if (error instanceof DrizzleQueryError)
    return `The database refused: ${error.cause?.message ?? "no reason given"}`;
  return error instanceof Error ? error.message : "It failed.";
}
