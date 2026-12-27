import "server-only";
import { z } from "zod";
import { createPdfFile } from "@/lib/files/store";
import { writeTool } from "@/lib/mcp/registry";

export const fileCreate = writeTool({
  name: "file_create",
  description:
    "Create a downloadable PDF document for the owner and return an expiring link (valid for 24 hours).",
  input: z.strictObject({
    title: z.string().trim().min(1).max(160),
    body: z.string().trim().min(1).max(20_000),
    filename: z.string().trim().min(1).max(80).optional(),
  }),
  prepare: (_ctx, { title }) => ({
    capabilities: ["files.write"],
    summary: `Create PDF "${title}".`,
  }),
  async write({ app, connection, writeId }, { title, body, filename }) {
    const created = await createPdfFile(app, {
      tenantId: connection.tenantId,
      writeId,
      title,
      body,
      filename,
    });
    return {
      text: `Created ${created.filename} (expires in 24 hours): ${created.url}`,
    };
  },
});
