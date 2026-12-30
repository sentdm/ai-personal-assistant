/**
 * `npm run profiles:delete -- --live`: delete the Sender Profiles of departed tenants once they
 * have cooled off, and any whose key was lost. Without --live it only lists them. A deleted
 * profile and its number can't be brought back.
 */
import { withOperator } from "./lib";
import { deleteExpired } from "./pool";

const live = process.argv.includes("--live");

void withOperator(async (op) => {
  const { deleted, refused } = await deleteExpired(op, { live });
  for (const { sentProfileId, why } of refused)
    console.log(`Left ${sentProfileId} alone. ${why}`);
  if (live) console.log(`${deleted.length} deleted.`);
  else {
    for (const id of deleted) console.log(`Would delete ${id}`);
    console.log(`${deleted.length} to delete. Add --live to do it.`);
  }
  if (refused.length > 0) process.exitCode = 1;
});
