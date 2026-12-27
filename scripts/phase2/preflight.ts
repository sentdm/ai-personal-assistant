/** What has to be true before the live user's agent is set up. Only reads. */
import type { App } from "@/lib/app";
import { readCredential } from "@/lib/credentials";
import { findProvision, senderProblem } from "../../dev/connect-agent";

export async function problemsBeforeLive(
  app: App,
  options: {
    key: string;
    appUrl: string;
    accountId: string;
    sender: string;
    testNumbers: string[];
    /** Asks our own app over the internet. */
    fetch?: typeof fetch;
  },
): Promise<string[]> {
  const { key, appUrl, sender, testNumbers, accountId } = options;
  const problems: string[] = [];
  const user = await findProvision(app, key);
  if (!user) problems.push("Nobody is registered yet.");
  if (user?.finishedAt) problems.push("The agent is already set up.");
  if (!app.providers.calendar)
    problems.push("GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET aren't set.");
  else if (user && !(await readCredential(app, user.tenantId, "google")))
    problems.push("The user's Google Calendar isn't connected.");
  if (!app.providers.search) problems.push("EXA_API_KEY isn't set.");

  const channels = await app.sent.channels.list();
  // One wrong key here would set up an agent on somebody else's account.
  if (channels.customer_id !== accountId)
    problems.push("SENT_DM_API_KEY isn't for SENT_PROFILE_ID.");
  const { items } = await app.sent.agents.list();
  const taken = senderProblem(sender, {
    ...{ channels, agents: items, testNumbers },
    ownAgentId: user?.sentAgentId,
  });
  if (taken) problems.push(`LIVE_SENDER_NUMBER: ${taken}`);
  const { ready, account_items } = await app.sent.agents.getPrerequisites();
  if (!ready)
    problems.push(
      `The Sent account isn't ready: ${JSON.stringify(account_items)}`,
    );

  // Our app has to be up and refuse a caller with no token.
  const answer = await (options.fetch ?? fetch)(`${appUrl}/api/mcp`, {
    method: "POST",
    body: "{}",
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  }).catch(() => undefined);
  if (answer?.status !== 401)
    problems.push(
      `${appUrl}/api/mcp ${answer ? `answered ${answer.status}` : "didn't answer"}. It should answer 401.`,
    );
  return problems;
}
