/** `npm run local`: start everything and leave it running for `npm run chat`. */
import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { claudeBrain, DEFAULT_MODEL } from "./claude-brain";
import { startLocal, stopWithProcess } from "./local";

export const STUB_PORT = 4310;

/** Only this one variable is taken from .env.local. The real Sent keys stay in the file. */
function anthropicKey(): string | undefined {
  const saved = existsSync(".env.local")
    ? parseEnv(readFileSync(".env.local", "utf8")).ANTHROPIC_API_KEY
    : undefined;
  return process.env.ANTHROPIC_API_KEY || saved || undefined;
}

async function main(): Promise<void> {
  const apiKey = anthropicKey();
  if (!apiKey) {
    console.error("Add ANTHROPIC_API_KEY to .env.local first.");
    process.exit(1);
  }
  const model = process.env.CHAT_MODEL || DEFAULT_MODEL;
  const local = await startLocal({
    stubPort: STUB_PORT,
    brain: (log) => claudeBrain({ apiKey, model, log }),
  });
  stopWithProcess(local);
  const lines = [
    `Ready, with ${model}. The website is at ${local.url}`,
    "",
    "To text an assistant, in another terminal:",
    "",
    "  npm run chat -- --as maya",
    "  npm run chat -- --as sam",
    "  npm run chat -- --as stranger   (texts Maya's assistant)",
    "",
    "After a stranger texts, Maya's tools stop working for five minutes, on purpose.",
    "Press Ctrl+C to stop. Everything saved is thrown away.",
  ];
  console.log(lines.join("\n"));
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
