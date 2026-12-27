import { createSocket } from "node:dgram";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  createPageFetcher,
  resolveName,
  type Network,
} from "@/lib/web/fetch-page";

let port: string;
let answer: (request: IncomingMessage, response: ServerResponse) => void;
const seen: string[] = [];

const server = createServer((request, response) => {
  seen.push(`${request.headers.host}${request.url}`);
  answer(request, response);
});
beforeAll(async () => {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  port = String((server.address() as AddressInfo).port);
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});
beforeEach(() => {
  seen.length = 0;
});

/** Names resolve to the test server, which is the only address allowed. */
function open(
  path: string,
  network: Partial<Network> = {},
  signal = AbortSignal.timeout(5_000),
) {
  const fetchPage = createPageFetcher({
    resolve: async () => ["127.0.0.1"],
    isAllowed: (address) => address === "127.0.0.1",
    ports: new Set([port]),
    ...network,
  });
  const url = path.startsWith("http")
    ? path
    : `http://site.example:${port}${path}`;
  return fetchPage(url, signal);
}

const page = (body: string | Buffer, headers = {}) => {
  answer = (_request, response) =>
    response
      .writeHead(200, { "content-type": "text/html", ...headers })
      .end(body);
};

it("reads a page from the address it checked, looking the name up once", async () => {
  page("<h1>Hello</h1>");
  const resolve = vi.fn(async () => ["127.0.0.1"]);
  expect(await open("/a", { resolve })).toEqual({
    url: `http://site.example:${port}/a`,
    status: 200,
    text: "Hello",
    links: [],
  });
  expect(resolve).toHaveBeenCalledTimes(1);
  expect(seen).toEqual([`site.example:${port}/a`]);
});

it("checks every redirect", async () => {
  const to = (location: string) => {
    answer = (request, response) =>
      request.url === "/start"
        ? response.writeHead(302, { location }).end()
        : response.writeHead(200, { "content-type": "text/plain" }).end("ok");
  };
  to("/next");
  expect(await open("/start")).toMatchObject({ text: "ok" });
  for (const bad of [
    `http://10.0.0.1:${port}/`,
    `http://localhost:${port}/`,
    "http://site.example:22/",
    "file:///etc/passwd",
  ]) {
    to(bad);
    await expect(open("/start"), bad).rejects.toThrow(/public internet|http/);
  }
  answer = (_request, response) =>
    response.writeHead(302, { location: "/again" }).end();
  await expect(open("/start")).rejects.toThrow("too many times");
});

it("connects to nothing private", async () => {
  page("secret");
  const mixed = async () => ["127.0.0.1", "10.0.0.1"];
  await expect(open("/", { resolve: mixed })).rejects.toThrow(
    "public internet",
  );
  await expect(open("/", { resolve: async () => [] })).rejects.toThrow();
  await expect(open("http://user:pass@site.example/")).rejects.toThrow();
  // With the real rules, no spelling of this machine's address gets through.
  const real = createPageFetcher();
  for (const host of [
    "127.0.0.1",
    "2130706433",
    "0x7f.1",
    "[::1]",
    "[::ffff:7f00:1]",
    "localhost",
  ])
    await expect(
      real(`http://${host}/`, AbortSignal.timeout(1_000)),
      host,
    ).rejects.toThrow("public internet");
  expect(seen).toEqual([]);
});

it("limits size, packed or not, and refuses files", async () => {
  page("a".repeat(3 * 1024 * 1024), { "content-type": "text/plain" });
  const big = await open("/");
  expect(big.text).toHaveLength(20_000 + "\n[The rest was cut.]".length);

  page(gzipSync(Buffer.alloc(50 * 1024 * 1024, "b")), {
    "content-type": "text/plain",
    "content-encoding": "gzip",
  });
  expect((await open("/")).text).toMatch(/^b+\n\[The rest was cut\.\]$/);

  page("%PDF-1.7", { "content-type": "application/pdf" });
  await expect(open("/")).rejects.toThrow("isn't a page with text");
});

it("gives up on a slow page and hides why a connection failed", async () => {
  answer = () => {};
  await expect(open("/", {}, AbortSignal.timeout(50))).rejects.toThrow(
    "took too long",
  );
  answer = (request) => request.socket.destroy();
  await expect(open("/")).rejects.toThrow("couldn't be reached");
});

it("gives up on many slow names at once when the call's time is up", async () => {
  const silent = createSocket("udp4");
  await new Promise<void>((done) => silent.bind(0, "127.0.0.1", done));
  const servers = [`127.0.0.1:${silent.address().port}`];
  const started = performance.now();
  const found = await Promise.all(
    Array.from({ length: 10 }, (_, n) =>
      resolveName(`slow-${n}.example`, AbortSignal.timeout(100), servers),
    ),
  );
  silent.close();
  expect(found.flat()).toEqual([]);
  expect(performance.now() - started).toBeLessThan(1_000);
});

it("lists each address a page links to once, with none that aren't web pages", async () => {
  page(
    `<a href="/b#top">B</a><a href="/b">B</a><a href="/a">Self</a><a href="mailto:x@y.example">M</a>
     <a href="javascript:alert(1)">J</a> See https://other.example/c.`,
  );
  expect((await open("/a")).links).toEqual([
    `http://site.example:${port}/b`,
    "https://other.example/c",
  ]);
  page(links(200));
  expect((await open("/a")).links).toHaveLength(50);
});

const links = (count: number) =>
  Array.from({ length: count }, (_, i) => `<a href="/l${i}">l</a>`).join("");
