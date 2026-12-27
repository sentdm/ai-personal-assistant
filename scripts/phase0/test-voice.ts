/**
 * Voice routing on the test number: `test-voice.ts status | enable | model | bind | unbind`.
 * Never touches the default line, which belongs to another agent.
 */
import {
  newWrite,
  profileClient,
  requireState,
  run,
  show,
  testNumber,
  tunnelUrl,
} from "./lib";

run({
  status: async () => {
    const { voice } = await profileClient().channels.list();
    show(voice?.filter((v) => v.number === testNumber()) ?? []);
  },

  /**
   * Turns calls on with our server as the callback, so a later change to the agent can only
   * come from a deploy or a bind. Sent requires a callback or an agent.
   */
  enable: async () =>
    show(
      await profileClient().channels.addVoiceNumber(
        { number: testNumber(), callback_url: `${await tunnelUrl()}/voice` },
        newWrite("enable-voice"),
      ),
    ),

  /**
   * Adds a voice model and names the number again, so its new voice sender joins the agent.
   * Run `setup-agent.ts deploy` afterwards.
   */
  model: async () =>
    show(
      await profileClient().agents.updateDraft(
        requireState("agentId"),
        {
          channels: { sender_ids: [testNumber()] },
          models: {
            voice: {
              provider: "openai",
              model: "gpt-live-1.2",
              voice: "marin",
              key_source: "sent",
              call: {
                greeting: "Hi, this is the test agent.",
                tools: ["hangup"],
                max_call_seconds: 120,
              },
            },
          },
          label: "voice",
        },
        newWrite("voice-model"),
      ),
    ),

  "clear-callback": async () =>
    show(
      await profileClient().channels.updateVoiceNumber(
        testNumber(),
        { callback_url: null },
        newWrite("clear-callback"),
      ),
    ),

  bind: async () =>
    show(
      await profileClient().channels.updateVoiceNumber(
        testNumber(),
        { agent_id: requireState("agentId") },
        newWrite("bind-voice"),
      ),
    ),

  unbind: async () =>
    show(
      await profileClient().channels.updateVoiceNumber(
        testNumber(),
        { agent_id: null, status: "INACTIVE" },
        newWrite("unbind-voice"),
      ),
    ),
});
