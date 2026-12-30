/** `npm run profiles:check`: whether new Sender Profiles would work, and how many fit. Only reads. */
import { DrizzleQueryError } from "drizzle-orm/errors";
import { reasonFor } from "../errors";
import { withOperator } from "./lib";
import {
  CAMPAIGN_NUMBERS,
  campaignProblems,
  readSlots,
  readTerms,
} from "./pool";

void withOperator(async (op, config) => {
  // Printed at once, so a later failure can't hide them.
  const problems = await campaignProblems(op, config);
  for (const problem of problems) console.log(`Problem: ${problem}`);

  // Before the first deployment there is no table to read yet.
  const slots = await readSlots(op).catch((error: unknown) => {
    if (!(error instanceof DrizzleQueryError)) throw error;
    console.log(
      `${reasonFor(error)}. Counting on Sent only, so this leaves out any profiles we deleted.`,
    );
    return readSlots({ org: op.org });
  });
  console.log(
    `Campaign: ${CAMPAIGN_NUMBERS} numbers. The organization has ${slots.organization}, and ${slots.profiles} profiles inherit it.`,
  );
  console.log(
    `Free: ${slots.free}${slots.deleted > 0 ? `, or ${slots.freeAtWorst} if Sent kept the numbers of the ${slots.deleted} profiles we deleted` : ""}.`,
  );
  for (const line of await readTerms(op)) console.log(line);
  if (problems.length > 0)
    throw new Error("Not ready. See the problems above.");
  console.log("Ready to fill the pool.");
});
