import "server-only";
/**
 * Turn calls on for an agent's number. Sent took 22 seconds for this on 2026-12-30 and then
 * reported `agent_pending`, so it runs in a job of its own and texts work in the meantime. Its
 * docs say that calls follow within about an hour.
 */
import { randomUUID } from "node:crypto";
import type { SentClient } from "@/lib/sent/client";
import type { Channels } from "@/lib/sent/schemas";
import { holds } from "./agent-definition";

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

/**
 * Whether calls already reach the agent. False while Sent still moves the number, and when it
 * doesn't answer in time. On 2026-12-30 a live agent's number was still moving after an hour.
 */
export async function callsReachAgent(sent: SentClient): Promise<boolean> {
  try {
    const { voice } = await sent.channels.list({ timeoutMs: 2_000 });
    return (voice ?? []).some(
      (line) => line.status === "ACTIVE" && line.routes_to === "agent",
    );
  } catch {
    return false;
  }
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

  // Sent adds the line to a draft by itself, but not to a live agent. Until an agent has a line,
  // a deploy also leaves out its greeting and time limit. Both seen live on 2026-12-30.
  if (await isReady(sent, agentId)) return;
  await sent.agents.updateDraft(
    agentId,
    { channels: { sender_ids: [number] }, label: "calls" },
    write(),
  );
  await sent.agents.deploy(agentId, { label: "calls" }, write());
  if (!(await isReady(sent, agentId)))
    throw new Error("The agent doesn't have its voice line and settings.");
}

/** Whether the version that runs has the line, and the call settings that its draft has. */
async function isReady(sent: SentClient, agentId: string): Promise<boolean> {
  const { line } = await readLine(sent);
  const { status, channels, version } = await sent.agents.get(agentId);
  // Deploying would also start one that is paused.
  if (status !== "live") throw new Error(`The agent is ${status}.`);
  if (!answers(line)) throw new Error("The number doesn't go to the agent.");
  if (!version || !channels?.sender_ids?.includes(line!.sender_id ?? ""))
    return false;
  const [running, draft] = await Promise.all([
    sent.agents.getVersion(agentId, version.number),
    sent.agents.getDraft(agentId),
  ]);
  return holds(running.models?.voice?.call, draft.models?.voice?.call);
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
