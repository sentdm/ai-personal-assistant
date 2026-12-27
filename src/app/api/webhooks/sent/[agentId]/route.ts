import { drainAfter, withApp } from "@/lib/server";
import { handleAgentWebhook } from "@/lib/webhooks/agent-events";

export const maxDuration = 60;

/** `agentId` is our own ID for the agent, not Sent's. */
export async function POST(
  request: Request,
  { params }: RouteContext<"/api/webhooks/sent/[agentId]">,
): Promise<Response> {
  const { agentId } = await params;
  return withApp(async (app) => {
    const response = await handleAgentWebhook(app, agentId, request);
    if (response.ok) drainAfter(app);
    return response;
  });
}
