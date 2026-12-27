/** `npm run chat -- --as maya`: text the assistant from this terminal. */
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import type { ChatLine } from "./sent-stub/server";

const STUB = "http://127.0.0.1:4310";

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      as: { type: "string", default: "maya" },
      quiet: { type: "boolean", default: false },
    },
  });
  const as = encodeURIComponent(values.as);

  const watching = await fetch(`${STUB}/dev/watch?as=${as}`).catch(() => {
    console.error("Start it first, in another terminal: npm run local");
    process.exit(1);
  });
  if (!watching.ok || !watching.body) {
    console.error("Use --as maya, --as sam or --as stranger.");
    process.exit(1);
  }
  console.log(
    `You are texting as ${values.as}. ${values.quiet ? "" : "What the assistant does with its tools is in grey. "}Press Ctrl+C to leave.\n`,
  );

  const input = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  input.setPrompt("you> ");
  input.prompt();
  input.on("line", (line) => {
    if (line.trim())
      void fetch(`${STUB}/dev/texts?as=${as}`, { method: "POST", body: line });
    input.prompt();
  });
  input.on("close", () => process.exit(0));

  function show(line: ChatLine): void {
    if (line.kind === "tool" && values.quiet) return;
    process.stdout.write("\r\x1b[K");
    console.log(
      line.kind === "text"
        ? `\x1b[36massistant>\x1b[0m ${line.text}\n`
        : `\x1b[90m  ${line.text.replaceAll("\n", "\n    ")}\x1b[0m`,
    );
    input.prompt(true);
  }

  let rest = "";
  const decoder = new TextDecoder();
  const reader = watching.body.getReader();
  for (;;) {
    const { done, value } = await reader.read().catch(() => ({
      done: true as const,
      value: undefined,
    }));
    if (done) break;
    rest += decoder.decode(value, { stream: true });
    const lines = rest.split("\n");
    rest = lines.pop()!;
    for (const line of lines) show(JSON.parse(line) as ChatLine);
  }
  console.log("\nThe local system stopped.");
  process.exit(0);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
