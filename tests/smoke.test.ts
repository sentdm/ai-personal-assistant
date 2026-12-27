import { expect, it } from "vitest";
import { getEnv } from "@/lib/env";
import * as instinct from "@/lib/instinct";
import { SentClient } from "@/lib/sent/client";

it("loads the foundation without any configuration", () => {
  expect(instinct.v1Policy()).toBeDefined();
  expect(SentClient).toBeTypeOf("function");
  expect(getEnv().SENT_LIVE_CALLS_ENABLED).toBe(false);
});
