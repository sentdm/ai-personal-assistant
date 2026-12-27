import "server-only";
import { Resolver } from "node:dns/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import type { Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { ToolError } from "@/lib/mcp/registry";
import { isPrivateName, isPublicAddress } from "./addresses";
import { readHtml } from "./html";
import { addressesIn, addressKey, MAX_PER_PAGE } from "./provenance";

const TIMEOUT_MS = 10_000;
const MAX_BYTES = 1024 * 1024;
const MAX_CHARS = 20_000;
const MAX_REDIRECTS = 5;
const READABLE =
  /^(text\/|application\/(json|xml|xhtml\+xml|[\w.+-]+\+(json|xml)))/i;

export interface Page {
  /** Where it ended up after any redirects. */
  url: string;
  status: number;
  text: string;
  /** Full addresses the page links to, or writes out in its text. The first few only. */
  links: string[];
}

export type FetchPage = (url: string, signal: AbortSignal) => Promise<Page>;

/** Tests replace these to reach a server on this machine. */
export interface Network {
  resolve(hostname: string, signal: AbortSignal): Promise<string[]>;
  isAllowed(address: string): boolean;
  /** Ports a page may be on. */
  ports: ReadonlySet<string>;
}

/**
 * Asks the name servers directly. The usual `lookup` has no time limit and only two run at once
 * in a process, so two slow names would hold up every other connection we open.
 */
export async function resolveName(
  hostname: string,
  signal: AbortSignal,
  servers?: string[],
): Promise<string[]> {
  signal.throwIfAborted();
  const resolver = new Resolver({ timeout: 2_000, tries: 2 });
  if (servers) resolver.setServers(servers);
  const cancel = () => resolver.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const answers = await Promise.allSettled([
      resolver.resolve4(hostname),
      resolver.resolve6(hostname),
    ]);
    return answers.flatMap((a) => (a.status === "fulfilled" ? a.value : []));
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

const publicInternet: Network = {
  resolve: resolveName,
  isAllowed: isPublicAddress,
  ports: new Set(["", "80", "443"]),
};

/** Reads public pages. Every redirect is checked like a new address. */
export function createPageFetcher(
  network: Network = publicInternet,
): FetchPage {
  return async (raw, outer) => {
    const signal = AbortSignal.any([outer, AbortSignal.timeout(TIMEOUT_MS)]);
    let url = parse(raw);
    try {
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const address = await checkedAddress(network, url, signal);
        const response = await get(url, address, signal);
        const status = response.statusCode ?? 0;
        const { location } = response.headers;
        if (status >= 300 && status < 400 && location) {
          response.destroy();
          url = parse(new URL(location, url).toString());
          continue;
        }
        return { url: url.toString(), status, ...(await read(response, url)) };
      }
    } catch (error) {
      if (error instanceof ToolError) throw error;
      throw new ToolError(
        signal.aborted
          ? "That page took too long to answer."
          : "That page couldn't be reached.",
      );
    }
    throw new ToolError("That page redirects too many times.");
  };
}

function parse(raw: string): URL {
  const url = URL.parse(raw);
  if (!url || !/^https?:$/.test(url.protocol))
    throw new ToolError("Give a full http or https address.");
  if (url.username || url.password)
    throw new ToolError("Addresses with a password in them aren't opened.");
  return url;
}

async function checkedAddress(
  network: Network,
  url: URL,
  signal: AbortSignal,
): Promise<string> {
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const refused = new ToolError("Only pages on the public internet work.");
  if (!network.ports.has(url.port)) throw refused;
  if (isIP(host)) {
    if (!network.isAllowed(host)) throw refused;
    return host;
  }
  if (isPrivateName(host)) throw refused;
  const addresses = await network.resolve(host, signal);
  signal.throwIfAborted();
  const [first] = addresses;
  if (!first) throw new ToolError("There is no site with that name.");
  // One private answer among public ones is a sign of a trick, so refuse them all.
  if (!addresses.every((a) => network.isAllowed(a))) throw refused;
  return first;
}

/** Connects to `address` and nowhere else. The name is used only for TLS and the Host header. */
function get(
  url: URL,
  address: string,
  signal: AbortSignal,
): Promise<IncomingMessage> {
  const request = url.protocol === "https:" ? httpsRequest : httpRequest;
  const family = isIP(address);
  return new Promise((resolve, reject) => {
    request(
      url,
      {
        signal,
        // A connection of its own, so nothing is reused that was opened for another check.
        agent: false,
        lookup: (_hostname, options, callback) =>
          options.all
            ? callback(null, [{ address, family }])
            : callback(null, address, family),
        headers: {
          "user-agent": "Mozilla/5.0 (compatible; InstinctFetch/1.0)",
          accept: "text/html,text/plain,application/json;q=0.9,*/*;q=0.5",
          "accept-encoding": "gzip, deflate, br",
        },
      },
      resolve,
    )
      .on("error", reject)
      .end();
  });
}

async function read(
  response: IncomingMessage,
  url: URL,
): Promise<Pick<Page, "text" | "links">> {
  const type = response.headers["content-type"] ?? "text/plain";
  if (!READABLE.test(type)) {
    response.destroy();
    throw new ToolError("That address isn't a page with text on it.");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    // Counted after unpacking, so a small file can't unpack into a huge one.
    for await (const chunk of unpacked(response)) {
      chunks.push(chunk as Buffer);
      size += (chunk as Buffer).length;
      if (size >= MAX_BYTES) break;
    }
  } finally {
    response.destroy();
  }
  const raw = new TextDecoder().decode(
    Buffer.concat(chunks).subarray(0, MAX_BYTES),
  );
  const page = /html/i.test(type)
    ? readHtml(raw)
    : { text: raw.trim(), hrefs: [] };
  const text = page.text.slice(0, MAX_CHARS);
  return {
    text: page.text.length > MAX_CHARS ? `${text}\n[The rest was cut.]` : text,
    links: linksOf(url, [...page.hrefs, ...addressesIn(text)]),
  };
}

/** Each address once, without the page's own. */
function linksOf(page: URL, hrefs: string[]): string[] {
  const seen = new Set([addressKey(page.toString())]);
  const links: string[] = [];
  for (const href of hrefs) {
    if (links.length === MAX_PER_PAGE) break;
    const link = URL.parse(href, page);
    const key = link && addressKey(link.toString());
    if (!key || seen.has(key)) continue;
    seen.add(key);
    link.hash = "";
    links.push(link.toString());
  }
  return links;
}

function unpacked(response: IncomingMessage): Readable {
  const unpack = {
    gzip: createGunzip,
    "x-gzip": createGunzip,
    deflate: createInflate,
    br: createBrotliDecompress,
  }[response.headers["content-encoding"]?.toLowerCase() ?? ""];
  if (!unpack) return response;
  const stream = unpack();
  response.on("error", (error) => stream.destroy(error));
  return response.pipe(stream);
}
