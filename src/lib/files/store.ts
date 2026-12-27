import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, lt } from "drizzle-orm";
import type { App } from "@/lib/app";
import { fileLinks, generatedFiles } from "@/lib/db/schema";
import { getEnv } from "@/lib/env";
import { renderSimplePdf } from "./pdf";

export const DEFAULT_FILE_TTL_MS = 24 * 60 * 60 * 1000;

const hashToken = (token: string) =>
  createHash("sha256").update(token).digest("hex");

function safeFilename(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  const base = cleaned || "document";
  return base.toLowerCase().endsWith(".pdf") ? base : `${base}.pdf`;
}

export interface CreatedPdf {
  fileId: string;
  filename: string;
  url: string;
  expiresAt: Date;
}

/**
 * Generates a PDF, stores its bytes under forced RLS in `generated_files`, and returns an
 * expiring bearer download URL. Idempotent for repeated calls with the same `writeId`.
 */
export async function createPdfFile(
  app: App,
  input: {
    tenantId: string;
    writeId: string;
    title: string;
    body: string;
    filename?: string;
    ttlMs?: number;
    baseUrl?: string;
  },
): Promise<CreatedPdf> {
  const { tenantId, writeId, title, body, ttlMs = DEFAULT_FILE_TTL_MS } = input;
  const now = app.now();
  const expiresAt = new Date(now.getTime() + ttlMs);
  const filename = safeFilename(input.filename || title);
  const pdf = renderSimplePdf(title, body);
  const token = randomBytes(24).toString("base64url");
  const tokenHash = hashToken(token);

  // Clean up expired rows opportunistically.
  await app.db.tenant(tenantId, (tx) =>
    tx.delete(generatedFiles).where(lt(generatedFiles.expiresAt, now)),
  );
  await app.db.system((tx) =>
    tx.delete(fileLinks).where(lt(fileLinks.expiresAt, now)),
  );

  const fileId = await app.db.tenant(tenantId, async (tx) => {
    const [existing] = await tx
      .select({ id: generatedFiles.id })
      .from(generatedFiles)
      .where(eq(generatedFiles.writeId, writeId))
      .limit(1);
    if (existing) return existing.id;

    const [created] = await tx
      .insert(generatedFiles)
      .values({
        id: writeId,
        tenantId,
        writeId,
        filename,
        mimeType: "application/pdf",
        contentBase64: pdf.toString("base64"),
        expiresAt,
        createdAt: now,
      })
      .onConflictDoNothing()
      .returning({ id: generatedFiles.id });
    return created?.id ?? writeId;
  });

  await app.db.system((tx) =>
    tx
      .insert(fileLinks)
      .values({ fileId, tenantId, tokenHash, expiresAt, createdAt: now })
      .onConflictDoUpdate({
        target: fileLinks.fileId,
        set: { tokenHash, expiresAt },
      }),
  );

  const origin =
    input.baseUrl ?? getEnv().APP_BASE_URL ?? "https://app.example";
  return {
    fileId,
    filename,
    url: `${origin}/api/files/${fileId}?token=${token}`,
    expiresAt,
  };
}

export interface DownloadedFile {
  filename: string;
  mimeType: string;
  bytes: Buffer;
}

/** Looks up a file by its opaque expiring token and reads bytes under tenant RLS. */
export async function readFileByLink(
  app: App,
  input: { fileId: string; token: string },
): Promise<DownloadedFile | undefined> {
  if (!input.token) return undefined;
  const now = app.now();
  const [link] = await app.db.system((tx) =>
    tx
      .select({ tenantId: fileLinks.tenantId })
      .from(fileLinks)
      .where(
        and(
          eq(fileLinks.fileId, input.fileId),
          eq(fileLinks.tokenHash, hashToken(input.token)),
          gt(fileLinks.expiresAt, now),
        ),
      )
      .limit(1),
  );
  if (!link) return undefined;

  const [file] = await app.db.tenant(link.tenantId, (tx) =>
    tx
      .select({
        filename: generatedFiles.filename,
        mimeType: generatedFiles.mimeType,
        contentBase64: generatedFiles.contentBase64,
      })
      .from(generatedFiles)
      .where(
        and(
          eq(generatedFiles.id, input.fileId),
          gt(generatedFiles.expiresAt, now),
        ),
      )
      .limit(1),
  );
  if (!file) return undefined;

  return {
    filename: file.filename,
    mimeType: file.mimeType,
    bytes: Buffer.from(file.contentBase64, "base64"),
  };
}
