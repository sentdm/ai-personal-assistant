import "server-only";
import { z } from "zod";
import { wrapUntrusted } from "@/lib/instinct";
import { readTool, ToolError, writeTool } from "@/lib/mcp/registry";
import { provider } from "@/lib/providers";
import { formatTime } from "@/lib/time";
import { emailAddress } from "./fields";

const LIMIT = 15;
const MAX_BODY_CHARS = 20_000;
const emailId = z.string().min(1).max(200);

export const emailSearch = readTool({
  name: "email_search",
  needs: "emailRead",
  description:
    "Search the owner's inbox by sender, subject or text, newest first. Leave query out for the latest email.",
  input: z.strictObject({
    query: z.string().trim().max(200).optional(),
    unread_only: z.boolean().default(false),
  }),
  prepare: () => ({ capabilities: ["email.read"], summary: "Search email." }),
  async read({ app, connection }, { query, unread_only }) {
    const { tenantId, owner } = connection;
    const found = await provider(
      app.providers,
      "emailRead",
    )(tenantId).search({
      query,
      unreadOnly: unread_only,
      limit: LIMIT,
    });
    if (found.length === 0) return "No email matches.";
    const lines = found.map(
      (e) =>
        `- ${e.unread ? "Unread. " : ""}From ${e.from}, ${formatTime(e.at, owner.timeZone)}: ${e.subject} (id ${e.id})`,
    );
    return wrapUntrusted(lines.join("\n"), "inbox");
  },
});

export const emailRead = readTool({
  name: "email_read",
  needs: "emailRead",
  description: "Read one email in full. Find its id with email_search first.",
  input: z.strictObject({ id: emailId }),
  prepare: () => ({ capabilities: ["email.read"], summary: "Read an email." }),
  async read({ app, connection }, { id }) {
    const { tenantId, owner } = connection;
    const email = await provider(app.providers, "emailRead")(tenantId).get(id);
    if (!email) throw new ToolError("There is no email with that id.");
    const { from, to, subject, body, at } = email;
    const text =
      body.length > MAX_BODY_CHARS
        ? `${body.slice(0, MAX_BODY_CHARS)}\n[The rest was cut.]`
        : body;
    return wrapUntrusted(
      `From: ${from}\nTo: ${to.join(", ")}\nDate: ${formatTime(at, owner.timeZone)}\nSubject: ${subject}\n\n${text}`,
      "email",
    );
  },
});

export const emailSend = writeTool({
  name: "email_send",
  needs: "emailSend",
  description:
    "Send an email as the owner. They have to approve the exact text first.",
  input: z.strictObject({
    to: z.array(emailAddress).min(1).max(10),
    subject: z.string().trim().min(1).max(200),
    // Short enough for the owner to read all of it before approving.
    body: z.string().trim().min(1).max(1500),
    reply_to_id: emailId.optional(),
  }),
  async prepare({ app, connection }, { to, subject, body, reply_to_id }) {
    const sender = provider(app.providers, "emailSend")(connection.tenantId);
    await sender.checkConnected?.();
    if (reply_to_id) {
      const reader = app.providers.emailRead?.(connection.tenantId);
      if (!reader)
        throw new ToolError(
          "Replying by email id isn't supported because inbox reading is disabled. Send a new email instead.",
        );
      if (!(await reader.get(reply_to_id)))
        throw new ToolError("There is no email with that reply_to_id.");
    }
    return {
      capabilities: ["email.send"],
      summary: `Email ${to.join(", ")}. Subject: ${subject}. Text: ${body}`,
    };
  },
  async write({ app, connection, writeId }, args) {
    const { to, subject, body, reply_to_id } = args;
    await provider(
      app.providers,
      "emailSend",
    )(connection.tenantId).send(writeId, {
      to,
      subject,
      body,
      replyToId: reply_to_id,
    });
    return { text: `Sent "${subject}" to ${to.join(", ")}.` };
  },
});
