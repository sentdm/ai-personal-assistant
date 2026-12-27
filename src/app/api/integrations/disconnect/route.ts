import { z } from "zod";
import { resolveWebAccount } from "@/lib/auth/session";
import { disconnectIntegration } from "@/lib/composio/integrations";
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

    try {
      const result = await disconnectIntegration(app, {
        tenantId,
        toolkit: parsed.toolkit,
      });
      return Response.json(
        { ok: true, ...result },
        { status: 200, headers: NO_STORE },
      );
    } catch {
      return Response.json(
        { error: "disconnect_failed" },
        { status: 502, headers: NO_STORE },
      );
    }
  });
}
