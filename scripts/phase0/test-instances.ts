/**
 * Conversation tests: `test-instances.ts create-owner | list | visibility | wake [job] | events <id> | end <id> |
 * decisions | confirm <id>`. Contact IDs in the output are Sent's, not phone numbers.
 */
import { randomUUID } from "node:crypto";
import { requireEnv } from "@/lib/env";
import {
  newWrite,
  openInstances,
  profileClient,
  requireState,
  run,
  saveState,
  show,
} from "./lib";

function argument(): string {
  const value = process.argv[3];
  if (!value) throw new Error("Give an ID.");
  return value;
}

run({
  "create-owner": async () => {
    const result = await profileClient().instances.create(
      requireState("agentId"),
      {
        instances: [
          {
            phone_number: requireEnv("OWNER_PHONE"),
            context: { role: "owner", note: "OWNER-CONTEXT-1" },
          },
        ],
      },
      newWrite("create-owner"),
    );
    show(result);
    const owner = result.created[0] ?? result.existing[0];
    if (owner) saveState({ ownerInstanceId: owner.instance_id });
  },

  list: async () => {
    const list = await profileClient().instances.list(requireState("agentId"));
    show({ raw: list, open: openInstances(list) });
  },

  /** Replaces the context and asks for a turn. */
  wake: async () =>
    show(
      await profileClient().instances.update(
        requireState("agentId"),
        requireState("ownerInstanceId"),
        {
          context: {
            role: "owner",
            note: `WAKE-${Date.now()}`,
            // The agent skips a job it thinks it has done, so each one needs its own ID.
            job: `Job ${randomUUID().slice(0, 4)}: ${process.argv[3] ?? "Text the owner a reminder to water the plants. Include your note."}`,
          },
          wake: true,
        },
        newWrite("wake"),
      ),
    ),

  events: async () =>
    show(
      await profileClient().instances.listEvents(
        requireState("agentId"),
        argument(),
        { limit: 500 },
      ),
    ),

  end: async () => {
    await profileClient().instances.end(requireState("agentId"), argument());
    console.log("Ended.");
  },

  /**
   * Opens and ends the stranger's conversation repeatedly, reading the list straight after
   * each change. Shows whether an access check could read a stale list. Sends no messages,
   * because the agent is reactive. Leaves the last conversation open.
   */
  visibility: async () => {
    const sent = profileClient();
    const agentId = requireState("agentId");
    const isOpen = async (id: string) =>
      openInstances(await sent.instances.list(agentId, { limit: 200 })).some(
        (i) => i.id === id,
      );
    const trials = Number(process.argv[3] ?? 20);
    let missedOpen = 0;
    let missedEnd = 0;
    let reused = 0;
    for (let trial = 1; trial <= trials; trial++) {
      const { created, existing } = await sent.instances.create(
        agentId,
        { instances: [{ phone_number: requireEnv("STRANGER_PHONE") }] },
        newWrite("visibility"),
      );
      if (existing.length) reused += 1;
      const id = (created[0] ?? existing[0])!.instance_id;
      if (!(await isOpen(id))) missedOpen += 1;
      if (trial === trials) break;
      await sent.instances.end(agentId, id);
      if (await isOpen(id)) missedEnd += 1;
    }
    show({ trials, missedOpen, missedEnd, reused });
  },

  decisions: async () =>
    show(await profileClient().decisions.list(requireState("agentId"))),

  confirm: async () =>
    show(
      await profileClient().decisions.answer(
        requireState("agentId"),
        argument(),
        { status: "confirmed" },
        newWrite("confirm-decision"),
      ),
    ),
});
