import { z } from "zod";
import { resolveWebAccount } from "@/lib/auth/session";
import { startIntegrationConnect } from "@/lib/composio/integrations";
import { getEnv } from "@/lib/env";
import { withApp } from "@/lib/server";

const NO_STORE = { "cache-control": "no-store" };
const bodySchema = z.strictObject({
  toolkit: z.enum(["googlecalendar", "gmail"]),
});

export async function POST(request: Request): Promise<Response> {
  return withApp(async (app) => {
    const account = await resolveWebAccount(app.db, request.headers, app.now());
    const tenantId = account?.user?.tenantIds[0];
    if (!tenantId) {
      return Response.json(
        { error: "unauthorized" },
        { status: 401, headers: NO_STORE },
      );
    }

    let parsed: z.infer<typeof bodySchema>;
    try {
      parsed = bodySchema.parse(await request.json());
    } catch {
      return Response.json(
        { error: "invalid_body" },
        { status: 400, headers: NO_STORE },
      );
    }

    if (!app.composio?.authConfigs[parsed.toolkit]) {
      return Response.json(
        { error: "integration_not_configured" },
        { status: 503, headers: NO_STORE },
      );
    }

    const origin = (
      getEnv().APP_BASE_URL ?? new URL(request.url).origin
    ).replace(/\/$/, "");
    const callbackUrl = `${origin}/api/integrations/composio/callback?toolkit=${parsed.toolkit}`;

    try {
      const { redirectUrl } = await startIntegrationConnect(app, {
        tenantId,
        toolkit: parsed.toolkit,
        callbackUrl,
      });
      return Response.json({ redirectUrl }, { status: 200, headers: NO_STORE });
    } catch {
      return Response.json(
        { error: "connect_failed" },
        { status: 502, headers: NO_STORE },
      );
    }
  });
}
