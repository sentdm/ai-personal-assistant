import { toNextJsHandler } from "better-auth/next-js";
import { getAuth, isAuthConfigured } from "@/lib/auth/better-auth";
import { withApp } from "@/lib/server";

const NO_STORE = { "cache-control": "no-store" };

function handle(method: "GET" | "POST", request: Request): Promise<Response> {
  return withApp(async (app) => {
    if (!isAuthConfigured())
      return Response.json(
        { error: "not_configured" },
        { status: 503, headers: NO_STORE },
      );
    const handler = toNextJsHandler(getAuth(app.db));
    return handler[method](request);
  });
}

export function GET(request: Request): Promise<Response> {
  return handle("GET", request);
}

export function POST(request: Request): Promise<Response> {
  return handle("POST", request);
}
