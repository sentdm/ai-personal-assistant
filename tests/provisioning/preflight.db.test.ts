import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import type { App } from "@/lib/app";
import { saveCredential } from "@/lib/credentials";
import { provisionAgent, registerUser } from "../../dev/connect-agent";
import { problemsBeforeLive } from "../../scripts/phase2/preflight";
import { newPhone, setUpWorld } from "../support/world";

const world = setUpWorld({ calendar: "google" });
const { stub } = world;
const SENDER = "+12125550100";
const answering = (status: number) => async () => new Response("", { status });

function check(key: string, change: object = {}, app: App = world.app) {
  return problemsBeforeLive(app, {
    ...{ key, appUrl: "https://app.test", accountId: stub.accountId },
    ...{ sender: SENDER, testNumbers: ["+12125550199"] },
    fetch: answering(401),
    ...change,
  });
}

it("lists everything that is missing", async () => {
  const { db, providers } = world.app;
  const app = { ...world.app, db };
  app.providers = { fetchPage: providers.fetchPage };
  const problems = await check(
    randomUUID(),
    {
      ...{ accountId: randomUUID(), sender: "+12125550199" },
      fetch: answering(200),
    },
    app,
  );
  for (const reason of [
    /Nobody is registered/,
    /GOOGLE_CLIENT_ID/,
    /EXA_API_KEY/,
    /isn't for SENT_PROFILE_ID/,
    /tests use/,
    /answered 200/,
  ])
    expect(problems).toContainEqual(expect.stringMatching(reason));
});

it("is happy once the user and their calendar are there, then only once", async () => {
  const key = randomUUID();
  const user = { name: "Maya", phone: newPhone() };
  const { tenantId } = await registerUser(world.app, user, key);
  expect(await check(key)).toEqual([
    "The user's Google Calendar isn't connected.",
  ]);
  await saveCredential(world.app, tenantId, {
    ...{ provider: "google", scope: "calendar" },
    refreshToken: world.google.addAccount(tenantId),
  });
  expect(await check(key)).toEqual([]);
  expect(
    await check(key, { fetch: () => Promise.reject(new Error()) }),
  ).toEqual([expect.stringMatching(/didn't answer/)]);

  await provisionAgent(world.app, key, {
    ...{ appUrl: "https://app.test", accountId: stub.accountId },
    definition: { name: "Instinct", channels: { sender_ids: [SENDER] } },
  });
  expect(await check(key)).toEqual(["The agent is already set up."]);
  // The number now belongs to that agent, so nobody else can have it.
  const other = randomUUID();
  await registerUser(world.app, { name: "Sam", phone: newPhone() }, other);
  expect(await check(other)).toContainEqual(
    expect.stringMatching(/already uses it/),
  );
});
