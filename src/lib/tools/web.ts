import "server-only";
import { z } from "zod";
import { wrapUntrusted } from "@/lib/instinct";
import { readTool, ToolError, type ToolContext } from "@/lib/mcp/registry";
import { provider } from "@/lib/providers";
import { mayOpen, rememberAddresses } from "@/lib/web/provenance";

const remember = (
  { app, connection: { tenantId }, instanceId }: ToolContext,
  source: "search" | "page",
  addresses: string[],
) =>
  app.db.tenant(tenantId, (tx) =>
    rememberAddresses(
      tx,
      { tenantId, instanceId, source, now: app.now() },
      addresses,
    ),
  );

export const webSearch = readTool({
  name: "web_search",
  needs: "search",
  description:
    "Search the web. Returns titles, addresses and short excerpts. Use web_fetch to read a result.",
  input: z.strictObject({ query: z.string().trim().min(1).max(300) }),
  prepare: () => ({ capabilities: ["web.read"], summary: "Search the web." }),
  async read(context, { query }) {
    const { app, signal } = context;
    const hits = await provider(app.providers, "search").search(query, signal);
    if (hits.length === 0) return "No results.";
    await remember(
      context,
      "search",
      hits.map((h) => h.url),
    );
    const lines = hits.map(
      (h, i) => `${i + 1}. ${h.title}\n   ${h.url}\n   ${h.snippet}`,
    );
    return wrapUntrusted(lines.join("\n"), "web search");
  },
});

export const webFetch = readTool({
  name: "web_fetch",
  description:
    "Read the text of a public web page. It opens only an address your owner texted, one from a web search, or a link on a page you already opened, exactly as it was given. Never build or change an address. It can't sign in, run scripts or open files such as PDFs.",
  input: z.strictObject({ url: z.string().trim().min(1).max(2000) }),
  prepare: () => ({ capabilities: ["web.read"], summary: "Read a web page." }),
  async read(context, { url }) {
    if (!(await mayOpen(context, url)))
      throw new ToolError(
        "That address didn't come from your owner, a search or a page you opened, so it can't be opened. Use an address exactly as it was given, or ask your owner to text it to you.",
      );
    const page = await context.app.providers.fetchPage(url, context.signal);
    await remember(context, "page", [page.url, ...page.links]);
    const problem =
      page.status >= 400
        ? `The site answered with error ${page.status}.\n`
        : "";
    const body = [
      page.text || "(No text on this page.)",
      page.links.length > 0 && `Links on this page:\n${page.links.join("\n")}`,
    ];
    return `${problem}${wrapUntrusted(body.filter(Boolean).join("\n\n"), new URL(page.url).host)}`;
  },
});
