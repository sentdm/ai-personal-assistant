import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

function filesIn(directory: string): string[] {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

describe("server-only boundary", () => {
  const modules = filesIn("src/lib").filter((file) => /\.tsx?$/.test(file));
  const isPure = (file: string) =>
    file.startsWith(join("src/lib/instinct", "/"));

  it.each(modules.filter((file) => !isPure(file)))(
    "%s imports server-only",
    (file) => {
      expect(readFileSync(file, "utf8")).toMatch(/^import "server-only";$/m);
    },
  );

  it("finds modules on both sides", () => {
    expect(modules.filter(isPure).length).toBeGreaterThan(0);
    expect(modules.filter((file) => !isPure(file)).length).toBeGreaterThan(0);
  });
});

it("reference agent files match the manifest", () => {
  const root = "config/agent";
  const manifest = JSON.parse(
    readFileSync(join(root, "manifest.json"), "utf8"),
  ) as {
    files: Record<string, { sha256: string }>;
  };
  const listed = Object.entries(manifest.files);
  const present = filesIn(root).filter((file) =>
    /(PERSONA|SKILL)\.md$/.test(file),
  );
  expect(listed.map(([file]) => join(root, file)).sort()).toEqual(
    present.sort(),
  );
  for (const [file, { sha256 }] of listed) {
    const actual = createHash("sha256")
      .update(readFileSync(join(root, file)))
      .digest("hex");
    expect(actual, file).toBe(sha256);
  }
});
