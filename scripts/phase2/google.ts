/** Signing in to Google from a terminal, and a check of what Google's documents leave open. */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { GOOGLE_TOKEN_URL } from "@/lib/providers/google-calendar";

const SIGN_IN_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const EVENTS_URL =
  "https://www.googleapis.com/calendar/v3/calendars/primary/events";
/** The least that reads and changes events on the user's own calendars, and nothing else. */
export const SCOPE = "https://www.googleapis.com/auth/calendar.events.owned";
const WAIT_MS = 5 * 60_000;

export interface GoogleApp {
  clientId: string;
  clientSecret: string;
  fetch?: typeof fetch;
}

/** Never repeats what Google sent, because it can hold a token. */
async function token(app: GoogleApp, form: Record<string, string>) {
  const response = await (app.fetch ?? fetch)(GOOGLE_TOKEN_URL, {
    method: "POST",
    body: new URLSearchParams({
      ...form,
      client_id: app.clientId,
      client_secret: app.clientSecret,
    }),
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`Google answered ${response.status}.`);
  return (await response.json()) as {
    access_token?: string;
    refresh_token?: string;
    scope?: string;
  };
}

/**
 * Google sends the browser back to this machine with a code. `state` proves the answer belongs
 * to this sign-in, and the PKCE verifier makes a stolen code useless.
 */
export async function signIn(
  app: GoogleApp,
  show: (url: string) => void,
  waitMs = WAIT_MS,
): Promise<{ refreshToken: string; scope: string }> {
  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  let finish!: (code: string) => void;
  let fail!: (error: Error) => void;
  const answer = new Promise<string>((resolve, reject) => {
    [finish, fail] = [resolve, reject];
  });
  const server = createServer((request, response) => {
    const { pathname, searchParams } = new URL(request.url!, "http://x");
    // Anything on this machine can call this port, so ignore what isn't ours.
    if (pathname !== "/" || searchParams.get("state") !== state) {
      response.writeHead(404).end();
      return;
    }
    const code = searchParams.get("code");
    response
      .writeHead(200, { "content-type": "text/plain", connection: "close" })
      .end(code ? "Done. You can close this page." : "Google said no.");
    if (code) finish(code);
    else fail(new Error("Google didn't allow it."));
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const redirect_uri = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const timer = setTimeout(
    () => fail(new Error("Nobody signed in. Run it again.")),
    waitMs,
  );
  try {
    show(
      `${SIGN_IN_URL}?${new URLSearchParams({
        ...{ client_id: app.clientId, redirect_uri, state, scope: SCOPE },
        ...{ response_type: "code", access_type: "offline" },
        // Without this Google leaves out the refresh token the second time.
        prompt: "consent",
        code_challenge_method: "S256",
        code_challenge: createHash("sha256")
          .update(verifier)
          .digest("base64url"),
      })}`,
    );
    const { refresh_token, scope = "" } = await token(app, {
      ...{ grant_type: "authorization_code", code: await answer },
      ...{ code_verifier: verifier, redirect_uri },
    });
    // People can untick a permission on Google's page.
    if (!scope.split(" ").includes(SCOPE))
      throw new Error("Calendar access wasn't given. Run it again.");
    if (!refresh_token) throw new Error("Google sent no refresh token.");
    return { refreshToken: refresh_token, scope };
  } finally {
    clearTimeout(timer);
    server.close();
  }
}

/**
 * Makes one event on the real calendar, tries what our adapter relies on, and deletes it. No
 * guests, so nobody is told.
 */
export async function checkAssumptions(
  app: GoogleApp,
  refreshToken: string,
  now = new Date(),
): Promise<Record<string, boolean>> {
  const { access_token } = await token(app, {
    grant_type: "refresh_token",
    refresh_token: refreshToken,
  });
  const call = (method: string, path = "", body?: object, etag?: string) =>
    (app.fetch ?? fetch)(`${EVENTS_URL}${path}?sendUpdates=none`, {
      method,
      headers: {
        authorization: `Bearer ${access_token}`,
        "content-type": "application/json",
        ...(etag && { "if-match": etag }),
      },
      ...(body && { body: JSON.stringify(body) }),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
  const id = randomUUID().replaceAll("-", "");
  const start = new Date(now.getTime() + 24 * 60 * 60_000);
  const event = {
    ...{ id, summary: "Instinct check (safe to delete)" },
    transparency: "transparent",
    start: { dateTime: start.toISOString() },
    end: { dateTime: new Date(start.getTime() + 60_000).toISOString() },
  };
  try {
    const created = await call("POST", "", event);
    if (!created.ok)
      throw new Error(`Google answered ${created.status} to a new event.`);
    const { etag } = (await created.json()) as { etag: string };
    const again = await call("POST", "", event);
    const first = await call("PATCH", `/${id}`, { summary: "One" }, etag);
    const stale = await call("PATCH", `/${id}`, { summary: "Two" }, etag);
    const seen = await call("GET", `/${id}`);
    const { summary } = (await seen.json()) as { summary?: string };
    return {
      "a repeated event ID is refused with 409": again.status === 409,
      "a change with the current etag works": first.ok,
      "a change with an old etag is refused with 412": stale.status === 412,
      "the refused change didn't happen": summary === "One",
    };
  } finally {
    const gone = await call("DELETE", `/${id}`).catch(() => undefined);
    if (!gone || ![200, 204, 404, 410].includes(gone.status))
      console.error(`Delete the event "${event.summary}" by hand.`);
  }
}
