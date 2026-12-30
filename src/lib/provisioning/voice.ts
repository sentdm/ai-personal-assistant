import "server-only";
/**
 * Turn calls on for an agent's number. Sent took 22 seconds for this on 2026-12-30 and then
 * reported `agent_pending`, so it runs in a job of its own and texts work in the meantime. Its
 * docs say that calls follow within about an hour.
 */
import { randomUUID } from "node:crypto";
import type { SentClient } from "@/lib/sent/client";
import type { Channels } from "@/lib/sent/schemas";

/** Moving a number, or stopping an agent that has one. Shorter than a job's lease. */
export const VOICE_TIMEOUT_MS = 45_000;

const write = () => ({ idempotencyKey: `voice-${randomUUID()}` });

/** A tenant's profile has one number, and only one agent ever. */
export const smsNumbers = (channels: Channels) =>
  (channels.sms ?? []).flatMap((market) => market.numbers ?? []);

const lineOf = (channels: Channels, number: string) =>
  channels.voice?.find((v) => v.number === number);

const answers = (line: ReturnType<typeof lineOf>) =>
  line?.status === "ACTIVE" &&
  ["agent", "agent_pending"].includes(line.routes_to ?? "");

async function readLine(sent: SentClient) {
  const channels = await sent.channels.list();
  const [number, ...others] = smsNumbers(channels).flatMap(
    (n) => n.sender_value ?? [],
  );
  if (!number || others.length > 0)
    throw new Error("The profile doesn't have exactly one number.");
  return { number, line: lineOf(channels, number) };
}

/** Whether calls to the profile's number go to its agent, or are on their way there. */
export async function answersCalls(sent: SentClient): Promise<boolean> {
  return answers((await readLine(sent)).line);
}

/** Safe to repeat. Every step looks first at what is already done. */
export async function turnOnCalls(
  sent: SentClient,
  agentId: string,
): Promise<void> {
  const options = () => ({ ...write(), timeoutMs: VOICE_TIMEOUT_MS });
  const { number, line } = await readLine(sent);
  if (!answers(line)) {
    const agent_id = agentId;
    if (line)
      await sent.channels.updateVoiceNumber(
        number,
        { status: "ACTIVE", agent_id },
        options(),
      );
    else await sent.channels.addVoiceNumber({ number, agent_id }, options());
  }

  // An agent answers only on lines it holds. Sent added the line by itself on 2026-12-30, and
  // naming the number again is how it was added on 2026-12-26.
  if (await holdsLine(sent, agentId)) return;
  await sent.agents.updateDraft(
    agentId,
    { channels: { sender_ids: [number] }, label: "calls" },
    write(),
  );
  await sent.agents.deploy(agentId, { label: "calls" }, write());
  if (!(await holdsLine(sent, agentId)))
    throw new Error("The agent doesn't have its voice line.");
}

async function holdsLine(sent: SentClient, agentId: string): Promise<boolean> {
  const { line } = await readLine(sent);
  const { status, channels } = await sent.agents.get(agentId);
  // Deploying would also start one that is paused.
  if (status !== "live") throw new Error(`The agent is ${status}.`);
  if (!answers(line)) throw new Error("The number doesn't go to the agent.");
  return channels?.sender_ids?.includes(line!.sender_id ?? "") === true;
}

/** Calls to the number are declined from then on. Texts go on as before. */
export async function turnOffCalls(sent: SentClient): Promise<void> {
  const { number, line } = await readLine(sent);
  if (line?.status !== "ACTIVE") return;
  await sent.channels.updateVoiceNumber(
    number,
    { status: "INACTIVE", agent_id: null },
    { ...write(), timeoutMs: VOICE_TIMEOUT_MS },
  );
}
