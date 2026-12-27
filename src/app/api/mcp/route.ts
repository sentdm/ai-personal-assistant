import { createBroker } from "@/lib/mcp/broker";
import { connectionByToken } from "@/lib/mcp/connections";
import { handleMcpRequest } from "@/lib/mcp/handler";
import { drainAfter, withApp } from "@/lib/server";

export const maxDuration = 60;

export function POST(request: Request): Promise<Response> {
  return withApp(async (app) => {
    const response = await handleMcpRequest(request, {
      resolveConnection: connectionByToken(app.db),
      broker: createBroker(app),
    });
    if (response.ok) drainAfter(app);
    return response;
  });
}
