import { z } from "zod";
import { resolveWebAccount, SESSION_COOKIE } from "@/lib/auth/session";
import { teardownTenant } from "@/lib/provisioning/teardown";
import { withApp } from "@/lib/server";

const NO_STORE = { "cache-control": "no-store" };
const bodySchema = z.strictObject({
  tenantId: z.uuid(),
  confirm: z.literal("DELETE"),
});

export function POST(request: Request): Promise<Response> {
  return withApp(async (app) => {
    const account = await resolveWebAccount(app.db, request.headers, app.now());
    const user = account?.user;
    if (!user)
      return Response.json(
        { error: "unauthorized" },
        { status: 401, headers: NO_STORE },
      );

    let parsed: z.infer<typeof bodySchema>;
    try {
      parsed = bodySchema.parse(await request.json());
    } catch {
      return Response.json(
        { error: "invalid_body" },
        { status: 400, headers: NO_STORE },
      );
    }

    if (!user.tenantIds.includes(parsed.tenantId))
      return Response.json(
        { error: "forbidden" },
        { status: 403, headers: NO_STORE },
      );

    const result = await teardownTenant(app, { tenantId: parsed.tenantId });
    return Response.json(
      { ok: true, deletedAgentId: result.deletedAgentId },
      {
        status: 200,
        headers: {
          ...NO_STORE,
          "set-cookie": `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`,
        },
      },
    );
  });
}
