import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { DEMO_ORIGIN, DEPLOY_URL } from "@/components/site";

it("links the README to the same demo and Deploy button as the website", () => {
  const readme = readFileSync("README.md", "utf8");
  expect(readme).toContain(`(${DEPLOY_URL})`);
  expect(readme).toContain(`(${DEMO_ORIGIN})`);
});
