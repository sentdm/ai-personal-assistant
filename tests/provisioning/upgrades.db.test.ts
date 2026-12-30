import { describe, expect, it, vi } from "vitest";
import {
  createAgentRelease,
  pauseRelease,
  rollbackRelease,
  rolloutRelease,
} from "@/lib/provisioning/upgrades";
import { setUpWorld, type Person } from "../support/world";

const world = setUpWorld();

describe("staged agent upgrades with pause and rollback", () => {
  it("rolls out to canary subset, honors pause, and rolls back cleanly", async () => {
    const definition = {
      basics: { goal: "The v1 goal." },
      skills: [
        {
          ...{
            id: "s1",
            name: "Calendar",
            description: "Anything about time.",
          },
          markdown: "Check the calendar first.",
        },
      ],
    };
    const a1 = await world.addPerson({ name: "Alpha", definition });
    const a2 = await world.addPerson({ name: "Beta", definition });
    const a3 = await world.addPerson({ name: "Gamma", definition });

    const release = await createAgentRelease(world.app.db, {
      versionTag: "v2-canary",
      canaryCount: 1,
      definition: {
        basics: {
          goal: "Upgraded v2 goal text.",
          mode: "reactive",
          decisions: "auto",
        },
        skills: [{ id: "s2", name: "Other", markdown: "Something else." }],
      },
    });

    const canary = await rolloutRelease(world.app, release.id, {
      stage: "canary",
    });
    expect(canary.upgraded).toHaveLength(1);
    expect(canary.failed).toHaveLength(0);

    const upgraded = [a1, a2, a3].find(
      (a) => a.connectionId === canary.upgraded[0],
    )!;
    const untouched = [a1, a2, a3].find((a) => a !== upgraded)!;
    /** What the agent really runs, which a read of the agent itself doesn't show. */
    const running = async ({ sent, sentAgentId }: Person) => {
      const { version } = await sent.agents.get(sentAgentId);
      const { basics, skills } = await sent.agents.getVersion(
        sentAgentId,
        version!.number,
      );
      return { basics, skills };
    };
    expect(await running(upgraded)).toMatchObject({
      basics: { goal: "Upgraded v2 goal text." },
      skills: [{ name: "Other", markdown: "Something else." }],
    });
    expect(await running(untouched)).toMatchObject(definition);

    // Pausing prevents further rollout.
    await pauseRelease(world.app.db, release.id, world.now);
    await expect(
      rolloutRelease(world.app, release.id, { stage: "all" }),
    ).rejects.toThrow(/paused/);

    // Rolling back restores the upgraded canary agent.
    const rolled = await rollbackRelease(world.app, release.id);
    expect(rolled.rolledBack).toEqual(canary.upgraded);
    expect(rolled.failed).toHaveLength(0);
    expect(await running(upgraded)).toMatchObject(definition);
  });

  it("rolls back to what ran before the first try, after a retry", async () => {
    const definition = { basics: { goal: "The v1 goal." } };
    const person = await world.addPerson({ name: "Delta", definition });
    const release = await createAgentRelease(world.app.db, {
      versionTag: "v3",
      canaryCount: 100,
      definition: { basics: { goal: "The v3 goal." } },
    });
    // The first try dies after the deploy worked.
    const deploy = vi
      .spyOn(person.sent.agents, "deploy")
      .mockImplementationOnce(async (...args) => {
        deploy.mockRestore();
        await person.sent.agents.deploy(...args);
        throw new Error("connection lost");
      });
    const first = await rolloutRelease(world.app, release.id, {
      stage: "canary",
    });
    expect(first.failed).toEqual([person.connectionId]);
    const second = await rolloutRelease(world.app, release.id, {
      stage: "canary",
    });
    expect(second.upgraded).toEqual([person.connectionId]);
    const rolled = await rollbackRelease(world.app, release.id);
    expect(rolled.failed).toEqual([]);
    const { sent, sentAgentId } = person;
    const { version } = await sent.agents.get(sentAgentId);
    const { basics } = await sent.agents.getVersion(
      sentAgentId,
      version!.number,
    );
    expect(basics?.goal).toBe("The v1 goal.");
  });
});
