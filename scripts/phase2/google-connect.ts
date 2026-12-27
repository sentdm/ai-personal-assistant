/**
 * Connect the live user's Google Calendar: `npm run google:connect`, after `live:provision
 * register`. With `-- check` it tests Google's behavior with one temporary event.
 */
import { readCredential, saveCredential } from "@/lib/credentials";
import { requireEnv } from "@/lib/env";
import { findProvision } from "../../dev/connect-agent";
import { checkAssumptions, signIn } from "./google";
import { KEY, withLiveApp } from "./lib";

void withLiveApp(async (app) => {
  const google = {
    clientId: requireEnv("GOOGLE_CLIENT_ID"),
    clientSecret: requireEnv("GOOGLE_CLIENT_SECRET"),
  };
  const user = await findProvision(app, KEY);
  if (!user) throw new Error("Run `npm run live:provision -- register` first.");
  if (process.argv[2] === "check") {
    const token = await readCredential(app, user.tenantId, "google");
    if (!token) throw new Error("Connect a calendar first.");
    const results = await checkAssumptions(google, token);
    for (const [claim, held] of Object.entries(results))
      console.log(`${held ? "yes" : "NO "}  ${claim}`);
    if (Object.values(results).includes(false)) process.exitCode = 1;
    return;
  }
  const credential = await signIn(google, (url) =>
    console.log(`Open this and sign in as the live user:\n\n${url}\n`),
  );
  await saveCredential(app, user.tenantId, {
    provider: "google",
    ...credential,
  });
  console.log("Connected. The token is encrypted in the database.");
});
