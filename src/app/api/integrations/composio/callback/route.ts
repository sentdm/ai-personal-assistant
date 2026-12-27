import { z } from "zod";
import { resolveWebAccount } from "@/lib/auth/session";
import { completeIntegrationConnect } from "@/lib/composio/integrations";
import { getEnv } from "@/lib/env";
import { withApp } from "@/lib/server";

const toolkitSchema = z.enum(["googlecalendar", "gmail"]);

export async function GET(request: Request): Promise<Response> {
  return withApp(async (app) => {
    const origin = (
      getEnv().APP_BASE_URL ?? new URL(request.url).origin
    ).replace(/\/$/, "");
    const account = await resolveWebAccount(app.db, request.headers, app.now());
    const tenantId = account?.user?.tenantIds[0];
    if (!tenantId) {
      return Response.redirect(`${origin}/signin`, 302);
    }

    const url = new URL(request.url);
    const parsed = toolkitSchema.safeParse(url.searchParams.get("toolkit"));
    if (!parsed.success) {
      return Response.redirect(
        `${origin}/integrations?error=invalid_toolkit`,
        302,
      );
    }

    try {
      const result = await completeIntegrationConnect(app, {
        tenantId,
        toolkit: parsed.data,
      });
      if (!result.ok) {
        return Response.redirect(
          `${origin}/integrations?error=${encodeURIComponent(result.reason)}`,
          302,
        );
      }
      const key = result.status === "active" ? "connected" : "pending";
      return Response.redirect(
        `${origin}/integrations?${key}=${parsed.data}`,
        302,
      );
    } catch {
      return Response.redirect(
        `${origin}/integrations?error=verification_failed`,
        302,
      );
    }
  });
}
