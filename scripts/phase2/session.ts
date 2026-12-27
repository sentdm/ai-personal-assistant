/** What the live tests share: asking the tester, reading the server's log, saving results. */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { redact, RESULTS, show } from "../phase0/lib";

type LogEntry = Record<string, unknown> & { at: string; kind: string };

/** Says what to do and waits. Returns whatever the tester typed. */
export async function ask(instruction: string): Promise<string> {
  const terminal = createInterface({
    ...{ input: process.stdin, output: process.stdout },
  });
  try {
    return await terminal.question(`\n${instruction}\nThen press Enter. `);
  } finally {
    terminal.close();
  }
}

/** What the probe server saw. It writes one line for each thing. */
export function eventsSince(since: Date, kind: string): LogEntry[] {
  const file = join(RESULTS, "log.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LogEntry)
    .filter((e) => e.kind === kind && Date.parse(e.at) >= since.getTime());
}

export async function waitFor(
  check: () => boolean,
  timeoutMs = 180_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline)
      throw new Error("Nothing arrived in 3 minutes. Is live:server running?");
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

export async function record(name: string, evidence: object): Promise<void> {
  show(evidence);
  const notes = await ask(`${name}: type what you saw on the phone.`);
  const result = redact({ at: new Date().toISOString(), ...evidence, notes });
  const file = join(RESULTS, `${name}.json`);
  writeFileSync(file, JSON.stringify(result, null, 2), { mode: 0o600 });
  console.log(`Saved ${file}`);
}
