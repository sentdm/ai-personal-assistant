/**
 * Connect the Google Calendar of the user with OWNER_PHONE: `npm run google:connect`, after they
 * have signed up. With `-- check` it tests Google's behavior with one temporary event.
 */
import { and, eq } from "drizzle-orm";
import { readCredential, saveCredential } from "@/lib/credentials";
import { tenants, users } from "@/lib/db/schema";
import { requireEnv } from "@/lib/env";
import { checkAssumptions, signIn } from "./google";
import { withLiveApp } from "./lib";

void withLiveApp(async (app) => {
  const google = {
    clientId: requireEnv("GOOGLE_CLIENT_ID"),
    clientSecret: requireEnv("GOOGLE_CLIENT_SECRET"),
  };
  const [user] = await app.db.system((tx) =>
    tx
      .select({ tenantId: tenants.id })
      .from(tenants)
      .innerJoin(users, eq(users.id, tenants.userId))
      .where(
        and(
          eq(users.phone, requireEnv("OWNER_PHONE")),
          eq(tenants.status, "active"),
        ),
      ),
  );
  if (!user) throw new Error("Nobody with OWNER_PHONE has signed up yet.");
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
