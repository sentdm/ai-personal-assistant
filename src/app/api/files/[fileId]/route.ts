import { z } from "zod";
import { readFileByLink } from "@/lib/files/store";
import { withApp } from "@/lib/server";

const uuid = z.uuid();
const NO_STORE = { "cache-control": "no-store" };

export async function GET(
  request: Request,
  { params }: RouteContext<"/api/files/[fileId]">,
): Promise<Response> {
  const { fileId } = await params;
  const token = new URL(request.url).searchParams.get("token") ?? "";
  if (!uuid.safeParse(fileId).success || !token)
    return Response.json(
      { error: "not_found" },
      { status: 404, headers: NO_STORE },
    );

  return withApp(async (app) => {
    const file = await readFileByLink(app, { fileId, token });
    if (!file)
      return Response.json(
        { error: "not_found" },
        { status: 404, headers: NO_STORE },
      );

    return new Response(new Uint8Array(file.bytes), {
      status: 200,
      headers: {
        "content-type": file.mimeType,
        "content-disposition": `attachment; filename="${file.filename}"`,
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
      },
    });
  });
}
