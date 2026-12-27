import { createHash } from "node:crypto";
import { get } from "node:http";
import { describe, expect, it } from "vitest";
import { GoogleStub } from "../../dev/google-stub";
import { checkAssumptions, SCOPE, signIn } from "../../scripts/phase2/google";

const visit = (url: string) =>
  new Promise<number>((resolve, reject) => {
    get(url, (response) => {
      response.resume();
      resolve(response.statusCode!);
    }).on("error", reject);
  });

function start(answer: GoogleStub["signInAnswer"], waitMs?: number) {
  const google = new GoogleStub();
  google.signInAnswer = answer;
  let shown!: (url: URL) => void;
  const page = new Promise<URL>((resolve) => (shown = resolve));
  const done = signIn(google, (url) => shown(new URL(url)), waitMs);
  // Handled where each test awaits it.
  done.catch(() => {});
  return { google, page, done };
}

describe("signIn", () => {
  it("asks for one permission, and ties the answer to this sign-in", async () => {
    const { google, page, done } = start({ refresh_token: "r1", scope: SCOPE });
    const { searchParams: asked } = await page;
    expect(asked.get("scope")).toBe(SCOPE);
    expect(asked.get("access_type")).toBe("offline");
    const back = asked.get("redirect_uri")!;
    expect(back).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    expect(await visit(`${back}/?code=stolen&state=wrong`)).toBe(404);
    expect(await visit(`${back}/?code=stolen`)).toBe(404);
    expect(google.signIns).toHaveLength(0);
    expect(await visit(`${back}/?code=good&state=${asked.get("state")}`)).toBe(
      200,
    );
    expect(await done).toEqual({ refreshToken: "r1", scope: SCOPE });

    const [sent] = google.signIns;
    expect(sent!.get("code")).toBe("good");
    const verifier = createHash("sha256").update(sent!.get("code_verifier")!);
    expect(verifier.digest("base64url")).toBe(asked.get("code_challenge"));
  });

  it.each([
    [{ refresh_token: "r1", scope: "openid" }, "code=x", /wasn't given/],
    [{ scope: SCOPE }, "code=x", /no refresh token/],
    [{}, "error=access_denied", /didn't allow/],
  ])("stops on %j and %s", async (answer, result, reason) => {
    const { page, done } = start(answer);
    const { searchParams } = await page;
    await visit(
      `${searchParams.get("redirect_uri")}/?${result}&state=${searchParams.get("state")}`,
    );
    await expect(done).rejects.toThrow(reason);
  });

  it("gives up when nobody signs in", async () => {
    await expect(start({}, 20).done).rejects.toThrow(/Nobody signed in/);
  });
});

it("checks Google's behavior and cleans up", async () => {
  const google = new GoogleStub();
  const token = google.addAccount("maya");
  const results = await checkAssumptions(google, token);
  expect(Object.values(results)).toEqual([true, true, true, true]);
  expect(google.events("maya")).toHaveLength(0);
  expect(google.writes.every((w) => w.mail === "none")).toBe(true);
});
