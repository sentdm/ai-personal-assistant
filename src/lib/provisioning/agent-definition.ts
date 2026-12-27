import "server-only";
/**
 * Read our agent's goal and skills from config/agent-v1, for the tools it will really have.
 *
 * A line ending in `<!-- if some_tool -->` is kept only when that tool is offered, and one
 * ending in `<!-- unless some_tool -->` only when it isn't. A skill that still names a tool
 * that isn't offered is left out whole, so the agent never promises what it can't do.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentDefinition, AgentSkill } from "@/lib/sent/types";
import { TOOLS } from "@/lib/tools";

const ROOT = "config/agent-v1";
const MARKER = / *<!-- (if|unless) (\w+) -->$/;

/** Anything with a `has`, such as the app's own map of tools. */
type Offered = Pick<ReadonlySet<string>, "has">;

function forTools(source: string, offered: Offered): string {
  const kept = source.split("\n").flatMap((line) => {
    const marker = MARKER.exec(line);
    if (!marker) return [line];
    const [whole, word, tool] = marker;
    if (!TOOLS.has(tool!)) throw new Error(`There is no tool named ${tool}.`);
    return offered.has(tool!) === (word === "if")
      ? [line.slice(0, -whole.length)]
      : [];
  });
  return renumber(kept)
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Close the gaps that dropped lines leave in numbered lists. */
function renumber(lines: string[]): string[] {
  let next = 1;
  return lines.map((line) => {
    if (!/^\d+\. /.test(line)) {
      next = 1;
      return line;
    }
    return line.replace(/^\d+/, String(next++));
  });
}

function missingTools(text: string, offered: Offered): string[] {
  const names = text.match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? [];
  return names.filter((name) => TOOLS.has(name) && !offered.has(name));
}

function readSkill(folder: string, offered: Offered): AgentSkill | undefined {
  const file = join(ROOT, "skills", folder, "SKILL.md");
  const match = /^---\nname: (.+)\ndescription: (.+)\n---\n\n([\s\S]+)$/.exec(
    readFileSync(file, "utf8"),
  );
  if (!match) throw new Error(`${file} needs a name and a description.`);
  const [, name, description] = match;
  if (name !== folder) throw new Error(`${file} is named ${name}.`);
  const markdown = forTools(match[3]!, offered);
  return missingTools(`${description} ${markdown}`, offered).length > 0
    ? undefined
    : { id: name, name, description, markdown };
}

export function loadAgentDefinition(offered: Offered): AgentDefinition {
  const goal = forTools(readFileSync(join(ROOT, "goal.md"), "utf8"), offered);
  const missing = missingTools(goal, offered);
  // Unlike a skill, the goal can't be left out.
  if (missing.length > 0)
    throw new Error(
      `goal.md names ${missing.join(", ")}, which isn't offered.`,
    );
  return {
    basics: {
      goal,
      mode: "reactive",
      // Approvals happen in our broker. Sent's own setting stops every message too.
      decisions: "auto",
    },
    skills: readdirSync(join(ROOT, "skills"))
      .sort()
      .map((folder) => readSkill(folder, offered))
      .filter((skill) => skill !== undefined),
  };
}
