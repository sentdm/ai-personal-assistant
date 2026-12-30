import { describe, expect, it } from "vitest";
import type { Providers } from "@/lib/providers";
import { TOOLS, toolsFor } from "@/lib/tools";
import { loadAgentDefinition } from "../../dev/agent-definition";

/** Only whether a provider is there matters. None of these is ever called. */
const there = {} as never;
const all: Providers = {
  calendar: there,
  emailRead: there,
  emailSend: there,
  search: there,
  fetchPage: there,
};
const none: Providers = { fetchPage: there };
const combinations: Providers[] = [
  ...[0, 1, 2, 3, 4, 5, 6, 7].map((bits) => ({
    ...none,
    ...(bits & 1 && { calendar: there }),
    ...(bits & 2 && { emailRead: there, emailSend: there }),
    ...(bits & 4 && { search: there }),
  })),
  // Production D4 mode: calendar + send-only Gmail + search (no emailRead).
  { calendar: there, emailSend: there, search: there, fetchPage: there },
  { emailSend: there, fetchPage: there },
];

function documentsFor(providers: Providers) {
  const tools = toolsFor(providers);
  const { basics, skills } = loadAgentDefinition(tools);
  return {
    tools,
    goal: basics!.goal!,
    skills: skills!.map((s) => s.name),
    text: [
      basics!.goal!,
      ...skills!.map((s) => `${s.description} ${s.markdown}`),
    ].join("\n"),
  };
}

/** What renderContext gives the agent. */
const CONTEXT = ["owner_name", "time_zone", "recent_memory", "job"];

describe.each(combinations)("with %o", (providers) => {
  const { tools, text } = documentsFor(providers);

  it("names only tools that are offered", () => {
    const args = [...tools.values()].flatMap((tool) =>
      Object.keys((tool.inputSchema.properties ?? {}) as object),
    );
    const known = new Set([...tools.keys(), ...CONTEXT, ...args]);
    // Every name with an underscore, in backticks or not, so a typo can't hide.
    const names = text.match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? [];
    expect(names.filter((name) => !known.has(name))).toEqual([]);
  });

  it("tells the agent about every tool", () => {
    expect([...tools.keys()].filter((name) => !text.includes(name))).toEqual(
      [],
    );
  });

  it("leaves no marker or gap behind", () => {
    expect(text).not.toMatch(/<!--|\n{3}/);
  });
});

it("offers a tool only when what it needs is there", () => {
  const { tools } = documentsFor(none);
  expect([...toolsFor(all).keys()]).toEqual([...TOOLS.keys()]);
  expect(tools.has("memory_save")).toBe(true);
  expect(
    [...tools.keys()].filter((n) => /^(calendar|email)_|^web_search/.test(n)),
  ).toEqual([]);
});

it("has all skills when everything is there", () => {
  const { skills, text } = documentsFor(all);
  expect(skills).toEqual([
    "bookings",
    "daily-brief",
    "documents",
    "email-send",
    "email-triage",
    "onboarding",
    "people-memory",
    "reminders",
    "research",
    "scheduling",
    "travel",
  ]);
  expect(text).not.toMatch(/iMessage|Maritime|takeover|Instinct|\/data/i);
});

it("exposes only email-send (not email-triage) in D4 send-only mode", () => {
  const { skills, tools, text } = documentsFor({
    calendar: there,
    emailSend: there,
    search: there,
    fetchPage: there,
  });
  expect(skills).toContain("email-send");
  expect(skills).toContain("documents");
  expect(skills).toContain("reminders");
  expect(skills).toContain("travel");
  expect(skills).toContain("people-memory");
  expect(skills).not.toContain("email-triage");
  expect(tools.has("email_send")).toBe(true);
  expect(tools.has("email_search")).toBe(false);
  expect(tools.has("email_read")).toBe(false);
  expect(text).toContain("can't read, list or search their email");
});

it("keeps every skill but email when email is off, and never offers to send one", () => {
  const { skills, text, goal } = documentsFor({
    ...all,
    emailRead: undefined,
    emailSend: undefined,
  });
  expect(skills).toEqual([
    "bookings",
    "daily-brief",
    "documents",
    "onboarding",
    "people-memory",
    "reminders",
    "research",
    "scheduling",
    "travel",
  ]);
  expect(goal).toContain("You can't read or send email.");
  expect(text).not.toMatch(/inbox|email them/i);
  // The second step went, so the third takes its number.
  expect(text).toMatch(
    /1\. Today's events.+\n2\. Anything they are waiting for/,
  );
});

it("keeps private things from a caller who isn't confirmed", () => {
  const { goal } = documentsFor(all);
  for (const part of [
    "Caller ID can be faked",
    "Until a tool has worked during the call",
    "from their own phone",
    "Saying the code out loud never counts",
  ])
    expect(goal).toContain(part);
});

it("explains strangers, L6 metadata ban, approvals, jobs and untrusted text", () => {
  for (const part of [
    "no `owner_name`",
    "built-in account, brand, profile or sender introspection tools",
    "approvals page",
    "A plain yes doesn't count",
    "never retry it automatically",
    "`job`",
    "<untrusted>",
  ])
    expect(documentsFor(none).goal).toContain(part);
});
