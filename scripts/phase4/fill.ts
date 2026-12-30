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
    /** Minutes to wait for numbers. */
    wait: { type: "string", default: "10" },
    live: { type: "boolean", default: false },
  },
});

void withOperator(async (op, config) => {
  const [count, minutes] = [Number(values.count), Number(values.wait)];
  if (!values.count || !Number.isInteger(count) || count < 0 || count > 49)
    throw new Error("Give --count, from 0 to 49.");
  if (!(minutes >= 0 && minutes <= 120))
    throw new Error("--wait is in minutes, up to 120.");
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
  const { ready, waiting } = await fillPool(op, {
    ...{ ...config, count, waitMs: minutes * 60_000 },
  });
  console.log(`${ready} became ready for signup.`);
  for (const { rowId, why } of waiting) console.log(`${rowId}: ${why}`);
  if (waiting.length > 0)
    console.log("Run `npm run profiles:fill -- --count 0 --live` later.");
});
