import { z } from "zod";
import { SMS_CONSENT_VERSION } from "@/app/signup/sms-consent";
import { resolveWebAccount } from "@/lib/auth/session";
import { getEnv } from "@/lib/env";
import { isAgentReady, signupForPilot } from "@/lib/provisioning/signup";
import { drainAfter, withApp } from "@/lib/server";

const NO_STORE = { "cache-control": "no-store" };
export const maxDuration = 60;

const bodySchema = z.strictObject({
  phone: z
    .string()
    .trim()
    .regex(
      /^\+[1-9]\d{7,14}$/,
      "Enter an E.164 phone number like +12125550100",
    ),
  name: z.string().trim().min(1).max(100),
  timeZone: z.string().trim().min(1).max(80).default("America/New_York"),
  consentSms: z.literal(true),
  consentVersion: z.literal(SMS_CONSENT_VERSION),
});

/** The signup page asks this until the agent is live. */
export function GET(request: Request): Promise<Response> {
  // Reading a header first keeps Next.js from running this during the build.
  request.headers.get("host");
  return withApp(async (app) => {
    const account = await resolveWebAccount(app.db, request.headers, app.now());
    if (!account)
      return Response.json(
        { error: "unauthorized" },
        { status: 401, headers: NO_STORE },
      );
    const ready = await isAgentReady(app, account.user?.tenantIds ?? []);
    return Response.json({ ready }, { status: 200, headers: NO_STORE });
  });
}

export function POST(request: Request): Promise<Response> {
  return withApp(async (app) => {
    const account = await resolveWebAccount(app.db, request.headers, app.now());
    if (!account)
      return Response.json(
        { error: "unauthorized" },
        { status: 401, headers: NO_STORE },
      );

    let parsed: z.infer<typeof bodySchema>;
    try {
      parsed = bodySchema.parse(await request.json());
      // Validate IANA time zone cleanly.
      new Intl.DateTimeFormat("en-US", { timeZone: parsed.timeZone });
    } catch {
      return Response.json(
        { error: "invalid_body" },
        { status: 400, headers: NO_STORE },
      );
    }

    const appUrl = getEnv().APP_BASE_URL;
    if (!app.agentTemplateId || !appUrl)
      return Response.json(
        { error: "not_configured" },
        { status: 503, headers: NO_STORE },
      );

    const result = await signupForPilot(app, {
      phone: parsed.phone,
      consentVersion: parsed.consentVersion,
      name: parsed.name,
      timeZone: parsed.timeZone,
      authUserId: account.authUserId,
      appUrl,
    });
    if (result.status === "in_use")
      return Response.json(
        { error: "in_use" },
        { status: 409, headers: NO_STORE },
      );
    if (result.status === "provisioning") drainAfter(app);

    return Response.json(result, { status: 200, headers: NO_STORE });
  });
}
