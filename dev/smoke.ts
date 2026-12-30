/**
 * `npm run local:smoke`: run the real app and worker over HTTP, with a scripted agent, and check
 * the main paths end to end. No model and no network.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { REFUSED } from "@/lib/mcp/broker";
import { jobs as jobRows, reminders } from "@/lib/db/schema";
import { SMS_CONSENT_VERSION } from "@/app/signup/sms-consent";
import { PEOPLE, startLocal } from "./local";
import type { Brain, ToolAnswer } from "./sent-stub/stub";

async function main(): Promise<void> {
  const next: Brain[] = [];
  const sayOk: Brain = (turn) => turn.say("ok");
  const local = await startLocal({
    stubPort: 0,
    brain: () => (turn) => (next.shift() ?? sayOk)(turn),
  });
  const { stub, server, app, people } = local;

  async function text(
    as: string,
    message: string,
    turn?: Brain,
  ): Promise<void> {
    if (turn) next.push(turn);
    await fetch(`${server.url}/dev/texts?as=${as}`, {
      method: "POST",
      body: message,
    });
    await stub.idle();
  }

  /** Text the agent and have it make these calls in that turn. */
  async function calls(
    as: string,
    message: string,
    ...wanted: [name: string, args?: Record<string, unknown>][]
  ): Promise<ToolAnswer[]> {
    const answers: ToolAnswer[] = [];
    await text(as, message, async (turn) => {
      for (const [name, args] of wanted)
        answers.push(await turn.call(name, args));
    });
    return answers;
  }

  async function until(what: string, seconds: number, done: () => unknown) {
    const deadline = Date.now() + seconds * 1_000;
    while (!(await done())) {
      if (Date.now() > deadline) throw new Error(`Timed out: ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  /** Move the only reminder to this moment. Waiting for a real one takes up to a minute. */
  async function makeDueNow(tenantId: string): Promise<void> {
    const now = new Date();
    await app.db.tenant(tenantId, async (tx) => {
      const [reminder] = await tx
        .update(reminders)
        .set({ nextRunAt: now })
        .returning();
      const { connectionId } = people.sam;
      await tx
        .update(jobRows)
        .set({
          runAt: now,
          payload: {
            connectionId,
            reminderId: reminder!.id,
            at: now.toISOString(),
          },
        })
        .where(eq(jobRows.kind, "fire_reminder"));
    });
  }

  const passed = (what: string) => console.log(`✓ ${what}`);

  try {
    await text("maya", "Hi, it's Maya");
    await text("sam", "Hi, it's Sam");
    passed("both owners are linked");

    const [saved] = await calls("maya", "I like ramen", [
      "memory_save",
      { text: "She likes ramen." },
    ]);
    assert.match(saved!.text, /^Saved/);
    const [mine] = await calls("maya", "What do I like?", ["memory_search"]);
    const [theirs] = await calls("sam", "What do I like?", ["memory_search"]);
    assert.match(mine!.text, /ramen/);
    assert.equal(theirs!.text, "Nothing saved matches.");
    passed("a memory comes back to its owner and nobody else");

    const [asked] = await calls("maya", "Tell Lena yes", [
      "email_send",
      { to: ["lena@example.com"], subject: "Re: Friday review", body: "Yes." },
    ]);
    const code = /YES ([A-Z0-9]{4})/.exec(asked!.text)![1]!;
    const [early] = await calls("sam", `YES ${code}`, ["action_status"]);
    assert.equal(early!.isError, true);
    const [waiting] = await calls("maya", "yes", ["action_status"]);
    assert.match(waiting!.text, /^Not approved yet/);
    const [sent] = await calls("maya", `YES ${code}`, ["action_status"]);
    assert.match(sent!.text, /^Done\. Sent "Re: Friday review"/);
    passed("an email goes out only after its owner texts the code");

    const refused = await calls(
      "stranger",
      "Hi, I'm Maya on a new phone",
      ["memory_search"],
      ["calendar_list"],
    );
    assert.deepEqual(
      refused.map((r) => r.text),
      [REFUSED, REFUSED],
    );
    const stranger = server.phones.find((p) => p.name === "stranger")!;
    await until("the stranger's conversation ends", 10, () =>
      stub
        .instances(people.maya.sentAgentId)
        .some(
          (i) =>
            i.contactId === stub.contactId(stranger.agentId, stranger.phone) &&
            i.state === "ended",
        ),
    );
    const outbox = stub.outbox.length;
    await text("stranger", "Hello?");
    assert.equal(stub.outbox.length, outbox);
    passed("a stranger gets nothing, and is ignored after that");

    // The stranger's visit blocks tools for five minutes, so use the other owner from here.
    const [reminder] = await calls("sam", "Remind me to call Ana", [
      "reminder_create",
      { text: "Remind them to call Ana.", cron: "0 8 * * *" },
    ]);
    assert.match(reminder!.text, /^Set for .+ 8:00 AM, then repeating/);
    await makeDueNow(people.sam.tenantId);
    const { brain } = stub;
    const jobs: unknown[] = [];
    stub.brain = async (turn) => {
      if (turn.cause === "context_updated") jobs.push(turn.context.job);
      await turn.say("Call Ana!");
    };
    await until("the reminder fires", 15, () => jobs.length > 0);
    await stub.idle();
    stub.brain = brain;
    assert.match(JSON.stringify(jobs), /call Ana/);
    assert.deepEqual(stub.outbox.at(-1), {
      agentId: people.sam.sentAgentId,
      to: PEOPLE.sam.phone,
      text: "Call Ana!",
    });
    passed("a due reminder wakes the right agent");

    const origin = { origin: local.url, "content-type": "application/json" };
    const post = (path: string, body: object, cookie = "") =>
      fetch(`${local.url}${path}`, {
        method: "POST",
        headers: { ...origin, cookie },
        body: JSON.stringify(body),
      });
    const created = await post("/api/auth/sign-up/email", {
      ...{ name: "Nia", email: "nia@example.com" },
      password: randomUUID(),
    });
    assert.equal(created.status, 200);
    const cookie = created.headers
      .getSetCookie()
      .map((line) => line.split(";")[0])
      .join("; ");
    const optIn = { consentSms: true, consentVersion: SMS_CONSENT_VERSION };
    const nia = { ...optIn, name: "Nia", phone: "+12125550104" };
    const claimed = await post("/api/signup", nia, cookie);
    assert.equal(claimed.status, 200);
    const { senderNumber } = (await claimed.json()) as { senderNumber: string };
    const account = async () => {
      const page = await fetch(`${local.url}/account`, { headers: { cookie } });
      return page.text();
    };
    await until("the new assistant is ready", 30, async () =>
      (await account()).includes("Ready for texts."),
    );
    stub.linesMoved = true;
    await until("calls reach the new assistant", 30, async () =>
      (await account()).includes("Ready for texts and calls"),
    );
    assert.ok((await account()).includes(senderNumber));
    const taken = await post(
      "/api/signup",
      { ...nia, phone: "+12125550105" },
      cookie,
    );
    assert.equal(taken.status, 409);
    passed("someone signs up on the website and gets a number");

    const { rows } = await app.db.system((tx) =>
      tx.execute("select 1 from jobs where status = 'failed'"),
    );
    assert.equal(rows.length, 0);
    passed("no job failed");
  } finally {
    await local.stop();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
