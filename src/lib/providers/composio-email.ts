import "server-only";
import { and, eq } from "drizzle-orm";
import { ComposioApiError, type ComposioClient } from "@/lib/composio/client";
import type { Database } from "@/lib/db/client";
import { integrations, providerWrites } from "@/lib/db/schema";
import { ToolError } from "@/lib/mcp/registry";
import type { EmailSendProvider, NewEmail } from "./email";

export class ComposioEmailUnclearError extends Error {
  override readonly name = "ComposioEmailUnclearError";
}

export interface ComposioEmailOptions {
  db: Database;
  client: ComposioClient;
  integrationsUrl: string;
  now?: () => Date;
}

/**
 * Send-only Gmail provider backed by Composio `GMAIL_SEND_EMAIL` (D4).
 * Never exposes read/list/search methods, and enforces at-most-once delivery on retries and
 * lost responses using the RLS-protected `provider_writes` journal.
 */
export function composioEmailSend(
  options: ComposioEmailOptions,
): (tenantId: string) => EmailSendProvider {
  return (tenantId) => ({
    async checkConnected(): Promise<void> {
      await connectedAccountId(options, tenantId);
    },

    async send(writeId: string, email: NewEmail): Promise<void> {
      const accountId = await connectedAccountId(options, tenantId);
      const existing = await readWrite(options.db, tenantId, writeId);
      if (existing?.status === "done") return;
      if (existing?.status === "in_flight") {
        throw new ToolError(
          "An earlier attempt to send this email timed out and may have already been delivered. Check your Sent folder before trying again.",
        );
      }

      const now = options.now?.() ?? new Date();
      await options.db.tenant(tenantId, (tx) =>
        tx.insert(providerWrites).values({
          tenantId,
          provider: "gmail",
          writeId,
          status: "in_flight",
          externalId: null,
          updatedAt: now,
        }),
      );

      const [recipientEmail, ...extraRecipients] = email.to;
      if (!recipientEmail) {
        await deleteWrite(options.db, tenantId, writeId);
        throw new ToolError(
          "At least one recipient email address is required.",
        );
      }

      try {
        const result = await options.client.executeTool({
          toolSlug: "GMAIL_SEND_EMAIL",
          connectedAccountId: accountId,
          userId: tenantId,
          args: {
            user_id: "me",
            recipient_email: recipientEmail,
            ...(extraRecipients.length > 0 && {
              extra_recipients: extraRecipients,
            }),
            subject: email.subject,
            body: email.body,
            is_html: false,
          },
        });

        if (!result.successful) {
          const err = (result.error ?? "").toLowerCase();
          if (isAuthProblem(err)) {
            await markExpired(options, tenantId);
            await deleteWrite(options.db, tenantId, writeId);
            throw new ToolError(
              `Gmail needs to be reconnected. Reconnect it at ${options.integrationsUrl} and try again.`,
            );
          }
          if (isDefiniteRejection(err)) {
            await deleteWrite(options.db, tenantId, writeId);
            throw new ToolError(
              "Gmail couldn't send that email. Check the recipient and try again.",
            );
          }
          throw new ComposioEmailUnclearError(
            "Gmail send returned an unclear response.",
          );
        }

        const externalId = extractMessageId(result.data);
        await options.db.tenant(tenantId, (tx) =>
          tx
            .update(providerWrites)
            .set({
              status: "done",
              externalId,
              updatedAt: options.now?.() ?? new Date(),
            })
            .where(
              and(
                eq(providerWrites.provider, "gmail"),
                eq(providerWrites.writeId, writeId),
              ),
            ),
        );
      } catch (error) {
        if (error instanceof ToolError) throw error;
        if (error instanceof ComposioApiError) {
          if (
            error.status === 401 ||
            error.status === 403 ||
            error.status === 410
          ) {
            await markExpired(options, tenantId);
            await deleteWrite(options.db, tenantId, writeId);
            throw new ToolError(
              `Gmail needs to be reconnected. Reconnect it at ${options.integrationsUrl} and try again.`,
            );
          }
          if (
            !error.outcomeUnknown &&
            error.status >= 400 &&
            error.status < 500
          ) {
            await deleteWrite(options.db, tenantId, writeId);
            throw new ToolError(
              "Gmail couldn't send that email. Check the recipient and try again.",
            );
          }
        }
        // Leave `in_flight` in place so a retry cannot send a duplicate email.
        throw new ComposioEmailUnclearError(
          "Gmail send outcome is unknown after a network or server error.",
        );
      }
    },
  });
}

async function connectedAccountId(
  options: ComposioEmailOptions,
  tenantId: string,
): Promise<string> {
  const [row] = await options.db.tenant(tenantId, (tx) =>
    tx
      .select({
        connectedAccountId: integrations.connectedAccountId,
        status: integrations.status,
      })
      .from(integrations)
      .where(eq(integrations.toolkit, "gmail"))
      .limit(1),
  );
  if (!row || row.status !== "active") {
    throw new ToolError(
      `Gmail isn't connected yet. Connect it at ${options.integrationsUrl} and try again.`,
    );
  }
  return row.connectedAccountId;
}

async function markExpired(
  options: ComposioEmailOptions,
  tenantId: string,
): Promise<void> {
  await options.db.tenant(tenantId, (tx) =>
    tx
      .update(integrations)
      .set({ status: "expired", updatedAt: options.now?.() ?? new Date() })
      .where(eq(integrations.toolkit, "gmail")),
  );
}

async function readWrite(db: Database, tenantId: string, writeId: string) {
  const [row] = await db.tenant(tenantId, (tx) =>
    tx
      .select()
      .from(providerWrites)
      .where(
        and(
          eq(providerWrites.provider, "gmail"),
          eq(providerWrites.writeId, writeId),
        ),
      )
      .limit(1),
  );
  return row;
}

async function deleteWrite(db: Database, tenantId: string, writeId: string) {
  await db.tenant(tenantId, (tx) =>
    tx
      .delete(providerWrites)
      .where(
        and(
          eq(providerWrites.provider, "gmail"),
          eq(providerWrites.writeId, writeId),
        ),
      ),
  );
}

function extractMessageId(data: unknown): string | null {
  if (!data || typeof data !== "object") return null;
  const rec = data as Record<string, unknown>;
  if (typeof rec.id === "string" && rec.id) return rec.id;
  if (
    rec.response_data &&
    typeof rec.response_data === "object" &&
    typeof (rec.response_data as Record<string, unknown>).id === "string"
  ) {
    return (rec.response_data as Record<string, unknown>).id as string;
  }
  return null;
}

function isAuthProblem(errorText: string): boolean {
  return (
    errorText.includes("invalid_grant") ||
    errorText.includes("unauthorized") ||
    errorText.includes("unauthenticated") ||
    errorText.includes("connected account") ||
    errorText.includes("token expired") ||
    errorText.includes("revoked")
  );
}

function isDefiniteRejection(errorText: string): boolean {
  return (
    errorText.includes("invalid recipient") ||
    errorText.includes("validation") ||
    errorText.includes("bad request") ||
    errorText.includes("400")
  );
}
