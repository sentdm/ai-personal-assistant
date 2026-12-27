import { expect, it } from "vitest";
import type { Database } from "@/lib/db/client";
import type { Env } from "@/lib/env";
import { realProviders } from "@/lib/providers";
import { toolsFor } from "@/lib/tools";
import type { Vault } from "@/lib/vault";

const outside = { db: {} as Database, vault: {} as Vault };
const google = { GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "secret" };
const composioCal = {
  COMPOSIO_API_KEY: "ak_test",
  COMPOSIO_GOOGLE_CALENDAR_AUTH_CONFIG_ID: "ac_cal",
};
const composioGmail = {
  COMPOSIO_API_KEY: "ak_test",
  COMPOSIO_GMAIL_AUTH_CONFIG_ID: "ac_gmail",
};
const exa = { EXA_API_KEY: "key" };
const toolsWith = (env: object) =>
  [
    ...toolsFor(
      realProviders({ SEARCH_MONTHLY_CAP_USD: 10, ...env } as Env, outside),
    ).keys(),
  ].join(" ");

it("offers only what is connected", () => {
  expect(toolsWith({})).not.toMatch(/calendar_|web_search|email_/);
  expect(toolsWith({})).toMatch(/web_fetch/);
  expect(toolsWith(google)).toMatch(/calendar_create/);
  expect(toolsWith(composioCal)).toMatch(/calendar_create/);
  expect(toolsWith({ GOOGLE_CLIENT_ID: "id" })).not.toMatch(/calendar_/);
  expect(toolsWith(exa)).toMatch(/web_search/);
});

it("offers only send-only email when Composio Gmail is configured, never inbox read/search (D4)", () => {
  expect(toolsWith({ ...composioCal, ...exa })).not.toMatch(/email_/);
  const withGmail = toolsWith({ ...composioCal, ...composioGmail, ...exa });
  expect(withGmail).toContain("email_send");
  expect(withGmail).not.toContain("email_search");
  expect(withGmail).not.toContain("email_read");
});
