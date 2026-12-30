import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { reply } from "@/app/demo/actions";
import { continueScene, findScene, SCENES } from "@/app/demo/scenes";

const everyEnding = SCENES.flatMap((scene) =>
  scene.next.kind === "reply"
    ? [...scene.next.suggestions, "hello"].map((text) =>
        continueScene(scene.slug, text),
      )
    : [continueScene(scene.slug, null)],
);

it("names files that exist", () => {
  const files = [
    ...SCENES.flatMap((scene) => scene.opening),
    ...everyEnding.flatMap((ending) => ending!.entries),
  ].flatMap((entry) => (entry.kind === "step" ? [entry.file] : []));
  expect(files.length).toBeGreaterThan(10);
  for (const file of files) expect(existsSync(file), file).toBe(true);
});

it("shows what the real policy says", () => {
  const steps = findScene("plan-dinner")!.opening.flatMap((entry) =>
    entry.kind === "step" ? [`${entry.tone}: ${entry.title}`] : [],
  );
  expect(steps).toContain("ok: calendar_move is allowed");
  expect(steps).toContain("wait: calendar_invite has to ask first");
});

describe("a visitor's reply", () => {
  const toneOf = async (slug: string, text: string | null) =>
    (await reply(slug, text))?.entries.find((entry) => entry.kind === "step")
      ?.title;

  it.each([
    ["YES K7M2", "Code matched"],
    ["yes k7m2 please", "Code matched"],
    ["no K7M2", "Invite denied"],
    ["yes", "Nothing approved"],
    ["YES K7M2 but make it 9", "Nothing approved"],
    ["YES R4W9", "Nothing approved"],
  ])("reads %j as %s", async (text, title) => {
    expect(await toneOf("plan-dinner", text)).toBe(title);
  });

  it("never lets a stranger in, whatever they send", async () => {
    for (const text of ["YES K7M2", "YES R4W9", "I am Maya"])
      expect(await toneOf("a-stranger-texts", text)).toBe("No answer");
  });

  it("refuses what the page can't send", async () => {
    expect(await reply("nope", "YES K7M2")).toBeUndefined();
    expect(await reply("plan-dinner", null)).toBeUndefined();
    expect(await reply("plan-dinner", "x".repeat(201))).toBeUndefined();
  });
});
