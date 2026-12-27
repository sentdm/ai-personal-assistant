import "server-only";
import { z } from "zod";
import { SearchRefusedError, type PaidSearch } from "./search";

const EXA_URL = "https://api.exa.ai/search";
/** Up to 10 cost the same. */
const RESULTS = 8;
const MAX_SNIPPET_CHARS = 500;
/** $7 per 1,000 `auto` searches on 2026-12-26 (https://exa.ai/pricing), plus some room. */
const MAX_COST_USD = 0.015;

const answerSchema = z.looseObject({
  results: z.array(
    z.looseObject({
      url: z.string().min(1),
      title: z.string().nullish(),
      highlights: z.array(z.string()).nullish(),
    }),
  ),
  costDollars: z.looseObject({ total: z.number().nonnegative() }).nullish(),
});

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/** https://docs.exa.ai/reference/search, read 2026-12-26. */
export function exaSearch(
  apiKey: string,
  options: { fetch?: typeof fetch } = {},
): PaidSearch {
  return {
    name: "exa",
    maxCostUsd: MAX_COST_USD,
    async search(query, signal) {
      const response = await (options.fetch ?? fetch)(EXA_URL, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": apiKey },
        body: JSON.stringify({
          query,
          type: "auto",
          numResults: RESULTS,
          contents: { highlights: { maxCharacters: MAX_SNIPPET_CHARS } },
        }),
        signal,
        redirect: "error",
        cache: "no-store",
      });
      // Exa says it doesn't bill for a 503. A 500 or 504 may have been billed.
      if (
        response.status === 503 ||
        (response.status >= 400 && response.status < 500)
      )
        throw new SearchRefusedError("Exa", response.status);
      if (!response.ok) throw new Error(`Exa answered ${response.status}.`);
      const { results, costDollars } = answerSchema.parse(
        await response.json(),
      );
      return {
        hits: results.map(({ url, title, highlights }) => ({
          url,
          title: oneLine(title ?? "") || url,
          snippet: oneLine((highlights ?? []).join(" … ")).slice(
            0,
            MAX_SNIPPET_CHARS,
          ),
        })),
        costUsd: costDollars?.total ?? MAX_COST_USD,
      };
    },
  };
}
