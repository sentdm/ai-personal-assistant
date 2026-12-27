import "server-only";

export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
}

export interface SearchProvider {
  search(query: string, signal: AbortSignal): Promise<SearchHit[]>;
}

/** A search service that charges. `limitedSearch` turns it into a SearchProvider. */
export interface PaidSearch {
  /** Names it in the spending table. */
  name: string;
  /** The most one search can cost. Set aside before each one. */
  maxCostUsd: number;
  search(
    query: string,
    signal: AbortSignal,
  ): Promise<{ hits: SearchHit[]; costUsd: number }>;
}

/** The service refused, so it didn't charge. After any other error it may have. */
export class SearchRefusedError extends Error {
  /** Reaches the audit log, so keep it to a name and a status. */
  override readonly name: string;
  constructor(service: string, status: number) {
    super(`${service} answered ${status}.`);
    this.name = `SearchRefused_${status}`;
  }
}

/** The same results for every search. For tests and local runs only. */
export const fixedSearch: SearchProvider = {
  search: async (query) => [
    {
      title: `Placeholder result for "${query}"`,
      url: "https://example.com/",
      snippet:
        "Web search isn't connected here. This is a fixed test result, not an answer.",
    },
    {
      title: "Example Domains",
      url: "https://www.iana.org/help/example-domains",
      snippet: "Why example.com exists. Also a fixed test result.",
    },
  ],
};
