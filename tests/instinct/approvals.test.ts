import { describe, expect, it } from "vitest";
import {
  ApprovalService,
  DEFAULT_APPROVAL_TTL_MS,
  approvalMethodFor,
  hashArguments,
  newApprovalCode,
  parseVerdict,
  type NewApproval,
} from "@/lib/instinct";
import { InMemoryApprovalRepository } from "../support/approval-repository";

const START = new Date("2026-12-26T12:00:00Z");

function setup() {
  let now = START;
  const repository = new InMemoryApprovalRepository();
  const service = new ApprovalService(repository, { now: () => now });
  let count = 0;
  const create = (extra: Partial<NewApproval> = {}) =>
    service.create({
      id: `approval-${++count}`,
      tenantId: "maya",
      instanceId: "instance-1",
      toolName: "email_send",
      argsHash: hashArguments("email_send", { to: "rina@example.com" }),
      summary: "Email Rina",
      capabilities: ["email.send"],
      ...extra,
    });
  const reply = (
    text: string,
    extra: { tenantId?: string; instanceId?: string } = {},
  ) =>
    service.settleReply({
      tenantId: "maya",
      instanceId: "instance-1",
      text,
      ...extra,
    });
  const advance = (ms: number) => (now = new Date(now.getTime() + ms));
  return { repository, create, reply, advance };
}

describe("newApprovalCode", () => {
  it("is four readable characters with a letter and a digit", () => {
    for (let i = 0; i < 500; i++) {
      expect(newApprovalCode()).toMatch(
        /^(?=.*[A-Z])(?=.*[2-9])[A-HJKMNP-Z2-9]{4}$/,
      );
    }
  });
});

describe("parseVerdict", () => {
  it.each([
    "yes",
    "Yes!",
    "ok",
    "sure",
    "go ahead",
    "do it",
    "approve",
    "yes please",
  ])("%s is a yes", (text) => {
    expect(parseVerdict(text)).toBe(true);
  });
  it.each([
    "no",
    "No.",
    "nope",
    "cancel",
    "don't",
    "don’t send it",
    "no thanks",
  ])("%s is a no", (text) => {
    expect(parseVerdict(text)).toBe(false);
  });
  it.each([
    "",
    "what time?",
    "maybe",
    "yesterday",
    "do",
    "ok, not that one",
    "sure, cancel it",
    "yes wait",
  ])("%j is not a verdict", (text) => {
    expect(parseVerdict(text)).toBeUndefined();
  });
});

describe("approvalMethodFor", () => {
  it("needs a signed-in page for money and access", () => {
    expect(approvalMethodFor(["purchase"])).toBe("signed_in");
    expect(approvalMethodFor(["trust.manage"])).toBe("signed_in");
    expect(approvalMethodFor(["email.send"], 12)).toBe("signed_in");
    expect(approvalMethodFor(["email.send"], Number.NaN)).toBe("signed_in");
    expect(approvalMethodFor(["email.send"])).toBe("reply_code");
  });
});

describe("hashArguments", () => {
  it("ignores key order and catches any other change", () => {
    const hash = hashArguments("email_send", {
      to: "a",
      body: { x: 1, y: [1, 2] },
    });
    expect(
      hashArguments("email_send", { body: { y: [1, 2], x: 1 }, to: "a" }),
    ).toBe(hash);
    expect(
      hashArguments("email_send", { to: "a", body: { x: 1, y: [2, 1] } }),
    ).not.toBe(hash);
    expect(
      hashArguments("email_draft", { to: "a", body: { x: 1, y: [1, 2] } }),
    ).not.toBe(hash);
  });
});

describe("ApprovalService", () => {
  it("creates a pending approval that expires", async () => {
    const { create } = setup();
    const approval = await create();
    expect(approval).toMatchObject({
      status: "pending",
      method: "reply_code",
      createdAt: START,
    });
    expect(approval.expiresAt.getTime() - START.getTime()).toBe(
      DEFAULT_APPROVAL_TTL_MS,
    );
  });

  it("settles once when the reply names the code, in any case or order", async () => {
    const { create, reply } = setup();
    const first = await create();
    const settled = await reply(`${first.code.toLowerCase()} yes please`);
    expect(settled).toMatchObject({
      approved: true,
      approval: { id: first.id, status: "approved" },
    });
    expect(await reply(`no ${first.code}`)).toBeUndefined();

    const second = await create();
    expect(await reply(`No ${second.code}`)).toMatchObject({
      approved: false,
      approval: { status: "denied" },
    });
  });

  it("lets only one of two simultaneous replies win", async () => {
    const { create, reply } = setup();
    const { code } = await create();
    const results = await Promise.all([
      reply(`yes ${code}`),
      reply(`yes ${code}`),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it("returns what the owner said beyond a no", async () => {
    const { create, reply } = setup();
    const { code } = await create();
    expect(
      (await reply(`No ${code}, and remind me to call mom at 6`))?.remainder,
    ).toBe("remind me to call mom at 6");
  });

  it.each([
    "Ok forget CODE",
    "ok nevermind CODE",
    "Yeah, skip CODE",
    "Ok what is CODE for?",
    "Ok CODE?",
    "Yes CODE but change Friday to Saturday",
    "Yes CODE, and remind me to call mom at 6",
    "Yes CODE at 6",
    "Yes CODE 👎",
    "Ok CODE mañana",
  ])("does not take %j as a yes", async (text) => {
    const { create, reply, repository } = setup();
    const { code } = await create();
    expect(await reply(text.replace("CODE", code))).toBeUndefined();
    expect(repository.rows[0]?.status).toBe("pending");
  });

  it.each([
    "YES CODE",
    "yes, CODE!",
    "“Yes CODE.”",
    "Yes please send it CODE 👍🏽",
    "CODE yes, thanks",
  ])("takes %j as a yes", async (text) => {
    const { create, reply } = setup();
    const { code } = await create();
    expect(await reply(text.replace("CODE", code))).toMatchObject({
      approved: true,
      remainder: "",
    });
  });

  it.each(["yes", "approve", "sure", "yes QQQ9"])(
    "ignores %j because it names no pending code",
    async (text) => {
      const { create, reply, repository } = setup();
      await create();
      expect(await reply(text)).toBeUndefined();
      expect(repository.rows[0]?.status).toBe("pending");
    },
  );

  it("ignores a code without a clear verdict", async () => {
    const { create, reply } = setup();
    const { code } = await create();
    expect(await reply(code)).toBeUndefined();
    expect(await reply(`what is ${code}?`)).toBeUndefined();
    expect(await reply(`ok, not ${code}`)).toBeUndefined();
  });

  it("ignores a reply that names two pending codes", async () => {
    const { create, reply } = setup();
    const [a, b] = [await create(), await create()];
    expect(await reply(`yes ${a.code} ${b.code}`)).toBeUndefined();
  });

  it("does not settle across users or conversations", async () => {
    const { create, reply, repository } = setup();
    const { code } = await create();
    expect(await reply(`yes ${code}`, { tenantId: "sam" })).toBeUndefined();
    expect(
      await reply(`yes ${code}`, { instanceId: "stranger" }),
    ).toBeUndefined();
    expect(repository.rows[0]?.status).toBe("pending");
  });

  it("does not settle money by text", async () => {
    const { create, reply } = setup();
    const approval = await create({ capabilities: ["purchase"], amountUsd: 5 });
    expect(approval.method).toBe("signed_in");
    expect(await reply(`yes ${approval.code}`)).toBeUndefined();
  });

  it("does not settle after expiry", async () => {
    const { create, reply, advance } = setup();
    const { code } = await create();
    advance(DEFAULT_APPROVAL_TTL_MS);
    expect(await reply(`yes ${code}`)).toBeUndefined();
  });
});
