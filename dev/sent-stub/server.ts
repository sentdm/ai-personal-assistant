/** Puts the stub on a loopback port, with a few extra routes for the chat. */
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import type { SentStub, SentText } from "./stub";

export interface Phone {
  name: string;
  phone: string;
  /** Whose agent this phone texts. */
  agentId: string;
}

/** Lines the chat prints: texts, and what the agent did with its tools. */
export type ChatLine =
  ({ kind: "text" } & SentText) | { kind: "tool"; text: string };

export interface StubServer {
  url: string;
  /** Who the chat can be. Filled in once the agents exist. */
  phones: Phone[];
  log(line: ChatLine): void;
  close(): Promise<void>;
}

export async function serveStub(
  stub: SentStub,
  port: number,
): Promise<StubServer> {
  const phones: Phone[] = [];
  const lines: ChatLine[] = [];
  const watchers = new Set<(line: ChatLine) => void>();
  const log = (line: ChatLine) => {
    lines.push(line);
    for (const watch of watchers) watch(line);
  };
  stub.onText = (text) => log({ kind: "text", ...text });

  const server = createServer((request, response) => {
    route(request, response).catch((error: unknown) => {
      console.error("stub:", error);
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });

  async function route(request: IncomingMessage, response: ServerResponse) {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    // A page in a browser on this machine could reach the port, so refuse it.
    if (request.headers.origin) return void response.writeHead(403).end();
    if (url.pathname.startsWith("/v3/")) {
      const body = await readAll(request);
      const answer = await stub.handle(
        new Request(url, {
          method: request.method,
          headers: request.headers as Record<string, string>,
          ...(body.length > 0 && { body: new Uint8Array(body) }),
        }),
      );
      response.writeHead(answer.status, Object.fromEntries(answer.headers));
      return void response.end(Buffer.from(await answer.arrayBuffer()));
    }
    const phone = phones.find((p) => p.name === url.searchParams.get("as"));
    if (url.pathname === "/dev/phones") return json(response, phones);
    if (!phone) return void response.writeHead(404).end();
    if (request.method === "POST" && url.pathname === "/dev/texts") {
      const text = (await readAll(request)).toString("utf8");
      await stub.receiveText(phone.agentId, phone.phone, text);
      return void response.writeHead(204).end();
    }
    if (url.pathname === "/dev/watch") {
      // One JSON object per line, for as long as the chat stays open.
      response.writeHead(200, { "content-type": "application/x-ndjson" });
      response.flushHeaders();
      const watch = (line: ChatLine) => {
        if (line.kind === "tool" || line.to === phone.phone)
          response.write(`${JSON.stringify(line)}\n`);
      };
      watchers.add(watch);
      request.on("close", () => watchers.delete(watch));
      return;
    }
    response.writeHead(404).end();
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    phones,
    log,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

function json(response: ServerResponse, body: unknown) {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

async function readAll(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}
