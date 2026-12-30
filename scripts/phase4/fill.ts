/**
 * `npm run profiles:fill -- --count <n> --live`: add Sender Profiles to the pool. Each one buys a
 * number. Without --live it only says what it would do.
 *
 * It is safe to run again after it stops. `--count 0` only finishes what is under way.
 */
import { parseArgs } from "node:util";
import { requireEnv } from "@/lib/env";
import { withOperator } from "./lib";
import { campaignProblems, fillPool, readSlots } from "./pool";

const { values } = parseArgs({
  options: {
    count: { type: "string" },
    live: { type: "boolean", default: false },
  },
});

void withOperator(async (op, config) => {
  const count = Number(values.count);
  if (!values.count || !Number.isInteger(count) || count < 0 || count > 49)
    throw new Error("Give --count, from 0 to 49.");
  if (!values.live) {
    const problems = await campaignProblems(op, config);
    const { free } = await readSlots(op);
    console.log(
      [...problems, `Would buy up to ${count} numbers. ${free} fit.`].join(
        "\n",
      ),
    );
    console.log("Add --live to do it.");
    return;
  }
  console.log(
    `Encrypting profile keys with ${requireEnv("CREDENTIAL_ENCRYPTION_KEY_ID")}. The server must use the same encryption key, or nobody can ever use them.`,
  );
  const { ready, waiting } = await fillPool(op, { ...config, count });
  console.log(`${ready} became ready for signup.`);
  for (const { rowId, why } of waiting) console.log(`${rowId}: ${why}`);
  if (waiting.length > 0)
    console.log(
      "Nothing more to do. The server asks about these every minute, and signup gets each one when its number works.",
    );
});
