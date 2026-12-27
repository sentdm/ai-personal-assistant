/**
 * Lets a Claude model play the agent in the local chat. It gets what our stub's agent has: the
 * goal, the skills, the context, the conversation and the granted tools. Sent's own prompt and
 * built-in tools aren't here, so wording and choices will differ on the real thing.
 */
import Anthropic from "@anthropic-ai/sdk";
import type { Brain, Turn } from "./sent-stub/stub";

export const DEFAULT_MODEL = "claude-sonnet-5-6";
const MAX_TOKENS = 4_000;
/** Enough for a brief with several lookups. A model stuck in a loop stops here. */
const MAX_STEPS = 12;

export type ToolLog = (line: string) => void;

export function claudeBrain(options: {
  apiKey: string;
  model?: string;
  log?: ToolLog;
}): Brain {
  const client = new Anthropic({ apiKey: options.apiKey });
  const { model = DEFAULT_MODEL, log = () => {} } = options;

  return async (turn) => {
    const messages = conversation(turn);
    for (let step = 0; step < MAX_STEPS; step++) {
      const response = await client.messages.create({
        model,
        max_tokens: MAX_TOKENS,
        system: systemPrompt(turn),
        tools: turn.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          input_schema: tool.inputSchema as Anthropic.Tool.InputSchema,
        })),
        messages,
      });
      messages.push({ role: "assistant", content: response.content });

      const calls = response.content.filter((b) => b.type === "tool_use");
      if (response.stop_reason !== "tool_use" || calls.length === 0) {
        const text = response.content
          .flatMap((b) => (b.type === "text" ? [b.text] : []))
          .join("\n")
          .trim();
        if (text) await turn.say(text);
        return;
      }
      const results: Anthropic.ToolResultBlockParam[] = [];
      for (const call of calls) {
        log(`→ ${call.name} ${JSON.stringify(call.input)}`);
        const answer = await turn.call(
          call.name,
          call.input as Record<string, unknown>,
        );
        log(`${answer.isError ? "✗" : "←"} ${answer.text}`);
        results.push({
          type: "tool_result",
          tool_use_id: call.id,
          content: answer.text,
          is_error: answer.isError,
        });
      }
      messages.push({ role: "user", content: results });
    }
    log("Stopped after too many steps.");
  };
}

function systemPrompt(turn: Turn): string {
  const skills = turn.skills.map(
    (s) =>
      `<skill name="${s.name}">\n${s.description}\n\n${s.markdown}\n</skill>`,
  );
  return [
    turn.goal,
    "# Skills",
    ...skills,
    `# Context\n\n${JSON.stringify(turn.context, null, 2)}`,
    "# Replying\n\nWhat you write at the end of your turn is sent as one text message. Write nothing if there is nothing to send.",
  ].join("\n\n");
}

/** Texts become messages. Tool results from earlier turns are gone, as they may be on Sent. */
function conversation(turn: Turn): Anthropic.MessageParam[] {
  const messages: { role: "user" | "assistant"; content: string }[] = [];
  const add = (role: "user" | "assistant", content: string) => {
    const last = messages.at(-1);
    if (last?.role === role) last.content += `\n${content}`;
    else messages.push({ role, content });
  };
  for (const { from, text } of turn.history)
    add(from === "contact" ? "user" : "assistant", text);
  if (turn.cause === "context_updated")
    add("user", "[Not a text. The app updated your context and woke you.]");
  // The API wants the owner to speak first, even when the agent did.
  if (messages[0]?.role === "assistant")
    messages.unshift({ role: "user", content: "[Conversation starts.]" });
  return messages;
}
