/**
 * `npm run agents:upgrade -- --tag <name> (--canary <n> | --all | --rollback) --live`: give the
 * agents that already run this checkout's goal, skills and model, and every tool the deployed
 * server offers. Without --live it only counts them.
 *
 * It is safe to stop and run again. Deploy the server first, and run it from the same commit.
 */
import { parseArgs } from "node:util";
import { profileClients } from "@/lib/profile-clients";
import {
  countUpgraded,
  createAgentRelease,
  currentRelease,
  findRelease,
  rollbackRelease,
  rolloutRelease,
} from "@/lib/provisioning/upgrades";
import { withProfiles } from "./lib";

const { values } = parseArgs({
  options: {
    tag: { type: "string" },
    /** Stop once this many agents run the release. */
    canary: { type: "string" },
    all: { type: "boolean", default: false },
    rollback: { type: "boolean", default: false },
    live: { type: "boolean", default: false },
  },
});

void withProfiles(async ({ db, vault, connect, now }) => {
  const { tag, all, rollback, live } = values;
  const canary =
    values.canary === undefined ? undefined : Number(values.canary);
  if (!tag || tag.length > 60)
    throw new Error("Give --tag, a name of up to 60 characters.");
  const choices = [canary !== undefined, all, rollback].filter(Boolean).length;
  // Counting needs none of them.
  if (choices > 1 || (live && choices === 0))
    throw new Error("Give one of --canary <n>, --all or --rollback.");
  if (canary !== undefined && !(Number.isInteger(canary) && canary > 0))
    throw new Error("--canary is how many agents should run the release.");

  const app = { db, now, sentFor: profileClients({ db, vault }, connect) };
  const saved = await findRelease(db, tag);
  if (!live) {
    const { upgraded, agents } = await countUpgraded(db, saved?.id);
    console.log(`${upgraded} of ${agents} agents run ${tag}.`);
    console.log("Add --live to do it.");
    return;
  }

  let releaseId = saved?.id;
  if (rollback) {
    if (!releaseId) throw new Error(`There is no release named ${tag}.`);
  } else {
    const definition = await currentRelease(app);
    if (!definition) throw new Error("There are no agents to upgrade.");
    ({ id: releaseId } = await createAgentRelease(db, {
      ...{ versionTag: tag, definition },
    }));
  }
  const { done, failed } = rollback
    ? await rollbackRelease(app, releaseId)
    : await rolloutRelease(app, releaseId, { canary });
  console.log(
    `${rollback ? "Rolled back" : "Upgraded"} ${done.length} agents.`,
  );
  for (const { agentId, why } of failed) console.log(`${agentId}: ${why}`);
  if (failed.length > 0) throw new Error("Run it again for the rest.");
});
