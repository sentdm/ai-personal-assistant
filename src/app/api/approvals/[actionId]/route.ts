import { z } from "zod";
import { decideWebApproval } from "@/lib/approvals/web";
import { resolveWebAccount } from "@/lib/auth/session";
import { drainAfter, withApp } from "@/lib/server";

const NO_STORE = { "cache-control": "no-store" };
export const maxDuration = 60;
const uuid = z.uuid();
const bodySchema = z.strictObject({
  tenantId: z.uuid(),
  decision: z.enum(["approve", "deny"]),
});

export async function POST(
  request: Request,
  { params }: RouteContext<"/api/approvals/[actionId]">,
): Promise<Response> {
  const { actionId } = await params;
  if (!uuid.safeParse(actionId).success)
    return Response.json(
      { error: "invalid_action" },
      { status: 400, headers: NO_STORE },
    );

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

    const result = await decideWebApproval(app, {
      tenantId: parsed.tenantId,
      actionId,
      decision: parsed.decision,
    });
    if (!result.ok)
      return Response.json(
        { error: result.reason },
        { status: 409, headers: NO_STORE },
      );

    drainAfter(app);
    return Response.json(result, { status: 200, headers: NO_STORE });
  });
}
