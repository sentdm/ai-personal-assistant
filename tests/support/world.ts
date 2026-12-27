import { randomBytes } from "node:crypto";
import { afterEach } from "vitest";
import type { App } from "@/lib/app";
import { runDueJobs } from "@/lib/jobs/run";
import { saveCredential } from "@/lib/credentials";
import { fakeProviders, type Providers } from "@/lib/providers";
import { googleCalendar } from "@/lib/providers/google-calendar";
import type { Tool } from "@/lib/mcp/registry";
import type { Page } from "@/lib/web/fetch-page";
import { createBroker } from "@/lib/mcp/broker";
import { connectionByToken } from "@/lib/mcp/connections";
import { handleMcpRequest } from "@/lib/mcp/handler";
import { SentClient } from "@/lib/sent/client";
import { TOOLS } from "@/lib/tools";
import { createVault } from "@/lib/vault";
import { handleAgentWebhook } from "@/lib/webhooks/agent-events";
import {
  connectAgent,
  type ConnectedAgent,
  type NewUser,
} from "../../dev/connect-agent";
import { GoogleStub } from "../../dev/google-stub";
import {
  noFaults,
  SentStub,
  type Brain,
  type ToolAnswer,
  type Turn,
} from "../../dev/sent-stub/stub";
import { setUpDatabase, type TestDatabase } from "./database";

const APP_URL = "https://app.test";

/** Real fetch rejects when its signal aborts, even if the other side never answers. */
function abortable(work: Promise<Response>, signal?: AbortSignal | null) {
  if (!signal) return work;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      const abort = () => reject(signal.reason as Error);
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    }),
  ]);
}

let phones = 0;

/** A new fictional number each time: 555-01xx in area codes 200 to 999. */
export function newPhone(): string {
  const n = phones++;
  const area = 200 + (Math.floor(n / 100) % 800);
  return `+1${area}55501${String(n % 100).padStart(2, "0")}`;
}

export interface Person extends ConnectedAgent {
  phone: string;
  /** Text the agent, and wait until the turn and every job it caused are done. */
  text(message: string, turn?: Brain): Promise<string[]>;
  /** Call a tool the way Sent would for this agent, outside any turn. */
  call(tool: string, args?: Record<string, unknown>): Promise<ToolAnswer>;
}

export interface WorldOptions {
  tools?: ReadonlyMap<string, Tool>;
  /** Our own fake, or the real adapter against a stand-in for Google. */
  calendar?: "fake" | "google";
}

/** The whole app against the Sent stub, with a clock the test controls. */
export class World {
  readonly stub: SentStub;
  readonly app: App;
  /** What web_fetch finds, by address. Any other address gives a page with no links. */
  readonly pages = new Map<string, Partial<Page>>();
  #now = new Date("2026-12-29T15:00:00Z");
  /** What the agent does on its next turns. With none left it says "ok". */
  #turns: Brain[] = [];

  /** Our app's calendar goes through this when the world is made with `calendar: "google"`. */
  readonly google: GoogleStub;
  readonly #calendar: "fake" | "google";

  constructor(
    readonly database: TestDatabase,
    { tools = TOOLS, calendar = "fake" }: WorldOptions = {},
  ) {
    this.#calendar = calendar;
    this.google = new GoogleStub();
    const { pages } = this;
    this.stub = new SentStub({
      now: () => this.#now,
      brain: (turn) => (this.#turns.shift() ?? sayOk)(turn),
      toolTimeoutMs: 1_500,
      fetch: (url, init) =>
        abortable(this.#serve(new Request(url, init)), init?.signal),
    });
    const vault = createVault(randomBytes(32), "test");
    let openGoogle: Providers["calendar"];
    const google = (tenantId: string) =>
      (openGoogle ??= googleCalendar({
        db: database.db,
        vault,
        clientId: this.google.clientId,
        clientSecret: this.google.clientSecret,
        requestMs: 200,
        fetch: (url, init) => this.google.fetch(url, init),
      }))(tenantId);
    this.app = {
      // Opened once the file's tests start.
      get db() {
        return database.db;
      },
      get providers() {
        return {
          ...fakeProviders(database.db),
          ...(calendar === "google" && { calendar: google }),
          fetchPage: async (url: string) => ({
            ...{ url, status: 200, text: "A page.", links: [] },
            ...pages.get(url),
          }),
        };
      },
      vault,
      tools,
      now: () => this.#now,
      limits: {
        ...{ toolMs: 1_000, ownerCheckMs: 300 },
        ...{ statusMs: 300, addressMs: 100 },
      },
      sent: new SentClient({
        apiKey: this.stub.apiKey,
        baseUrl: "http://127.0.0.1:9",
        timeoutMs: 1_000,
        fetch: (url, init) =>
          abortable(this.stub.handle(new Request(url, init)), init?.signal),
      }),
    };
  }

  reset(): void {
    this.#turns = [];
    Object.assign(this.stub.faults, noFaults());
    this.stub.listQueries.length = 0;
    this.google.faults.length = 0;
    this.pages.clear();
  }

  get now(): Date {
    return this.#now;
  }

  pass(ms: number): void {
    this.#now = new Date(this.#now.getTime() + ms);
  }

  /** Our app, as the two routes expose it. */
  async #serve(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/api/mcp")
      return handleMcpRequest(request, {
        resolveConnection: connectionByToken(this.app.db),
        broker: createBroker(this.app),
      });
    return handleAgentWebhook(this.app, pathname.split("/").at(-1)!, request);
  }

  async addPerson(user: Omit<NewUser, "phone"> & { phone?: string }) {
    const phone = user.phone ?? newPhone();
    const agent = await connectAgent(
      this.app,
      { ...user, phone },
      {
        appUrl: APP_URL,
        accountId: this.stub.accountId,
        definition: { name: `${user.name}'s assistant` },
      },
    );
    if (this.#calendar === "google")
      await saveCredential(this.app, agent.tenantId, {
        provider: "google",
        refreshToken: this.google.addAccount(agent.tenantId),
        scope: "calendar",
      });
    const person: Person = {
      ...agent,
      phone,
      text: (message, turn) =>
        this.textAs(phone, agent.sentAgentId, message, turn),
      call: (tool, args) => this.callAs(agent.token, tool, args),
    };
    return person;
  }

  /** Someone texts an agent. Returns what the agent texted back to them. */
  async textAs(
    phone: string,
    sentAgentId: string,
    message: string,
    turn?: Brain,
  ): Promise<string[]> {
    if (turn) this.#turns.push(turn);
    const before = this.stub.outbox.length;
    await this.stub.receiveText(sentAgentId, phone, message);
    await this.settle();
    // A stopped contact gets no turn, so take back one that wasn't used.
    this.#turns = this.#turns.filter((t) => t !== turn);
    return this.stub.outbox
      .slice(before)
      .filter((t) => t.to === phone && t.agentId === sentAgentId)
      .map((t) => t.text);
  }

  /** What the agent does when it is next woken or texted. */
  nextTurn(turn: Brain): void {
    this.#turns.push(turn);
  }

  /** Run turns, webhooks and due jobs until nothing is left to do. */
  async settle(): Promise<void> {
    do await this.stub.idle();
    while ((await this.runJobs()) > 0);
  }

  runJobs(): Promise<number> {
    return runDueJobs(this.app);
  }

  async callAs(
    token: string,
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<ToolAnswer> {
    const { status, body } = await this.rpc(token, "tools/call", {
      name,
      arguments: args,
    });
    if (status !== 200) return { text: `HTTP ${status}`, isError: true };
    const { content, isError } = body.result as {
      content: { text: string }[];
      isError: boolean;
    };
    return { text: content[0]!.text, isError };
  }

  async rpc(token: string, method: string, params?: object) {
    const response = await this.#serve(
      new Request(`${APP_URL}/api/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
      }),
    );
    const text = await response.text();
    return {
      status: response.status,
      body: (text ? JSON.parse(text) : {}) as Record<string, unknown>,
    };
  }
}

/** One world per test file. Tests add their own people, and the clock only moves forward. */
export function setUpWorld(options?: WorldOptions): World {
  const world = new World(setUpDatabase(), options);
  afterEach(() => world.reset());
  return world;
}

const sayOk: Brain = (turn: Turn) => turn.say("ok");
