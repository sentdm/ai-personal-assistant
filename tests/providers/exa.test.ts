import { expect, it, vi } from "vitest";
import { exaSearch } from "@/lib/providers/exa";

const { signal } = new AbortController();
const answering = (body: unknown, status = 200) =>
  vi.fn<typeof fetch>(async () => Response.json(body, { status }));

it("asks for short excerpts, and tidies what comes back", async () => {
  const fetch = answering({
    results: [
      { url: "https://a.example/", title: "A\n b", highlights: ["x  y", "z"] },
      { url: "https://b.example/", title: null },
    ],
    costDollars: { total: 0.007 },
  });
  const answer = await exaSearch("key", { fetch }).search("cafes", signal);
  expect(answer).toEqual({
    hits: [
      { url: "https://a.example/", title: "A b", snippet: "x y … z" },
      {
        url: "https://b.example/",
        title: "https://b.example/",
        snippet: "",
      },
    ],
    costUsd: 0.007,
  });
  const [url, init] = fetch.mock.calls[0]!;
  expect(url).toBe("https://api.exa.ai/search");
  expect(new Headers(init!.headers).get("x-api-key")).toBe("key");
  expect(JSON.parse(String(init!.body))).toMatchObject({ query: "cafes" });
});

it("counts the most it can cost when Exa doesn't say", async () => {
  const exa = exaSearch("key", { fetch: answering({ results: [] }) });
  expect((await exa.search("x", signal)).costUsd).toBe(exa.maxCostUsd);
});

it.each([
  [401, "SearchRefused_401"],
  [429, "SearchRefused_429"],
  [503, "SearchRefused_503"],
  [500, "Error"],
  [504, "Error"],
])("%i throws %s, without the key", async (status, name) => {
  const fetch = answering({ error: "bad key secret-key" }, status);
  const error = await exaSearch("secret-key", { fetch })
    .search("x", signal)
    .catch((e: Error) => e);
  expect(error).toMatchObject({ name });
  expect(String(error)).not.toContain("secret-key");
});
