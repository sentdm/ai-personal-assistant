import { readFileSync } from "node:fs";
import { parseEnv as parseDotenv } from "node:util";
import { describe, expect, it } from "vitest";
import { EnvError, parseEnv, requireEnv } from "@/lib/env";

const KEY = Buffer.alloc(32, 7).toString("base64");

describe("parseEnv", () => {
  it("accepts .env.example as copied, with sandbox on and live calls off", () => {
    const env = parseEnv(parseDotenv(readFileSync(".env.example", "utf8")));
    expect(env.SENT_SANDBOX_MODE).toBe(true);
    expect(env.SENT_LIVE_CALLS_ENABLED).toBe(false);
    expect(env.SENT_API_BASE_URL).toBe("https://api.sent.dm");
    expect(env.SENT_DM_API_KEY).toBeUndefined();
    expect(env.SENT_ORG_API_KEY).toBeUndefined();
  });

  it("lists every variable in .env.example", () => {
    const documented = Object.keys(
      parseDotenv(readFileSync(".env.example", "utf8")),
    ).sort();
    const source = readFileSync("src/lib/env.ts", "utf8");
    const declared = [...source.matchAll(/^ {4}([A-Z][A-Z0-9_]+):/gm)]
      .map((m) => m[1])
      .sort();
    expect(declared.length).toBeGreaterThan(5);
    expect(documented).toEqual(declared);
  });

  it.each([
    "https://api.sent.dm.evil.example",
    "http://api.sent.dm",
    "https://api.sent.dm/",
    "https://evil.example",
    "http://localhost.evil.example:80",
  ])("refuses to send API keys to %s", (url) => {
    expect(() => parseEnv({ SENT_API_BASE_URL: url })).toThrow(EnvError);
  });

  it.each([
    ["SENT_SANDBOX_MODE", "yes"],
    ["SENT_LIVE_CALLS_ENABLED", "yes"],
    ["APP_BASE_URL", "http://app.example"],
    ["SENT_PROFILE_ID", "profile-1"],
    ["DATABASE_URL", "mysql://db.example/app"],
    ["CREDENTIAL_ENCRYPTION_KEY", "dG9vLXNob3J0"],
  ])("rejects a bad %s without repeating the value", (name, value) => {
    let error: unknown;
    try {
      parseEnv({ [name]: value });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(EnvError);
    expect(String(error)).toContain(name);
    expect(String(error)).not.toContain(value);
  });

  it("requires a key ID with the encryption key", () => {
    expect(() => parseEnv({ CREDENTIAL_ENCRYPTION_KEY: KEY })).toThrow(
      /KEY_ID/,
    );
    expect(
      parseEnv({
        CREDENTIAL_ENCRYPTION_KEY: KEY,
        CREDENTIAL_ENCRYPTION_KEY_ID: "k1",
      }),
    ).toMatchObject({ CREDENTIAL_ENCRYPTION_KEY_ID: "k1" });
  });
});

it("requireEnv names the missing variable", () => {
  expect(() => requireEnv("SENT_ORG_API_KEY", parseEnv({}))).toThrow(
    "SENT_ORG_API_KEY is not set.",
  );
});
