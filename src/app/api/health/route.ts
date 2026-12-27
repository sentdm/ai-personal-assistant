import { sql } from "drizzle-orm";
import { withApp } from "@/lib/server";

const NO_STORE = { "cache-control": "no-store" };

export function GET(request: Request): Promise<Response> {
  // Reading a header keeps Next.js 16 from invoking this route during static build.
  request.headers.get("host");
  return withApp(async (app) => {
    try {
      await app.db.system((tx) => tx.execute(sql`select 1`));
      return Response.json(
        { ok: true, tools: [...app.tools.keys()] },
        { status: 200, headers: NO_STORE },
      );
    } catch {
      return Response.json(
        { ok: false, error: "db_unavailable" },
        { status: 503, headers: NO_STORE },
      );
    }
  });
}
