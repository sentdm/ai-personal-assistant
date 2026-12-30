/**
 * Fills and empties the pool of Sender Profiles, and checks that new ones can work.
 *
 * This is the only code that uses the organization's admin key, which can delete every profile.
 * It runs on an operator's machine. The server only reserves what is in the pool.
 */
import { randomUUID } from "node:crypto";
import { and, asc, eq, isNotNull, lte, or } from "drizzle-orm";
import type { Database } from "@/lib/db/client";
import { senderProfiles } from "@/lib/db/schema";
import { profileKeyFor } from "@/lib/provisioning/profile-pool";
import type { SentClient } from "@/lib/sent/client";
import { isRefusal, SentApiError } from "@/lib/sent/errors";
import type { SenderProfile } from "@/lib/sent/schemas";
import type { CreateSenderProfileRequest } from "@/lib/sent/types";
import type { Vault } from "@/lib/vault";

/** Counts the organization's own numbers and one for each profile that inherits the campaign. */
export const CAMPAIGN_NUMBERS = 49;
/** Sent replays a stored answer for 24 hours. Leave an hour for clocks that disagree. */
const REPLAY_MS = 23 * 60 * 60 * 1000;
const POLL_MS = 10_000;

export interface Operator {
  db: Database;
  vault: Vault;
  /** Holds the organization's admin key. */
  org: SentClient;
  /** Acts as one profile, with that profile's own key. */
  connect(apiKey: string): SentClient;
  now(): Date;
  wait(ms: number): Promise<void>;
  /** From SENT_PROTECTED_NUMBERS. A profile that has one is never handed out or deleted. */
  protectedNumbers: readonly string[];
  /** Never gets a phone number or a key. */
  log(line: string): void;
}

export interface PoolConfig {
  campaignId?: string;
  templateId?: string;
}

type Row = typeof senderProfiles.$inferSelect;

/** Our row's ID and nothing about a tenant. It is how a profile is found after a lost answer. */
const profileName = (rowId: string) => `Assistant ${rowId}`;

/** A retry must send the same bytes, so this depends on nothing but the row. */
const createRequest = (rowId: string): CreateSenderProfileRequest => ({
  name: profileName(rowId),
  short_name: "ASSISTANT",
  billing: { inherit: true },
  channels: { sms: { country: "US", number_type: "TEN_DLC" } },
  compliance: { brand: { inherit: true }, campaign: { inherit: true } },
});

const isMissing = (error: unknown) =>
  error instanceof SentApiError && error.status === 404;

// Checking ---------------------------------------------------------------

/** Why new profiles wouldn't work. Only reads. */
export async function campaignProblems(
  { org }: Pick<Operator, "org">,
  { campaignId, templateId }: PoolConfig,
): Promise<string[]> {
  const problems: string[] = [];
  const campaigns = await org.tenDlc.listCampaigns().catch((error: unknown) => {
    if (isMissing(error)) return [];
    throw error;
  });
  const [campaign, ...others] = campaigns;
  if (!campaign)
    problems.push(
      "The organization has no 10DLC campaign of its own. One that belongs to a Sender Profile can't be shared, so it has to be filed again for the organization.",
    );
  else if (others.length > 0)
    problems.push(
      `The organization has ${campaigns.length} campaigns (${campaigns.map((c) => c.status).join(", ")}). Sent doesn't say which one a new profile inherits.`,
    );
  else {
    if (!campaignId)
      problems.push(
        `SENT_CAMPAIGN_ID isn't set. The organization's campaign is ${campaign.id}.`,
      );
    else if (campaign.id !== campaignId)
      problems.push(
        "SENT_CAMPAIGN_ID isn't the organization's campaign. Use Sent's ID for it, not the one from The Campaign Registry.",
      );
    if (campaign.status !== "ACTIVE")
      problems.push(`The campaign is ${campaign.status}, not ACTIVE.`);
  }

  const { items } = await org.agentTemplates.list();
  const template = items.find((t) => t.id === templateId);
  if (!templateId)
    problems.push(
      `SENT_AGENT_TEMPLATE_ID isn't set. ${items.length > 0 ? `The organization has: ${items.map((t) => `${t.name} (${t.id})`).join(", ")}.` : "The organization has no agent template yet. Run profiles:save-template."}`,
    );
  else if (!template)
    problems.push(
      "SENT_AGENT_TEMPLATE_ID isn't one of the organization's agent templates.",
    );
  else if (template.scope !== "organization")
    problems.push(
      `The agent template's scope is ${template.scope}, so other Sender Profiles can't use it.`,
    );
  return problems;
}

export interface Slots {
  /** The organization's own numbers. */
  organization: number;
  /** Profiles that inherit the campaign. */
  profiles: number;
  /** Profiles we deleted. Sent doesn't say whether their numbers came off the campaign. */
  deleted: number;
  free: number;
  /** If no deleted profile's number was released. */
  freeAtWorst: number;
}

/** Without the database it can't count the profiles we deleted. */
export async function readSlots({
  db,
  org,
}: Pick<Operator, "org"> & Partial<Pick<Operator, "db">>): Promise<Slots> {
  const rows = db ? await rowsOnSent(db) : [];
  const { numbers } = await org.tenDlc.listNumbers();
  const inheriting = (await allProfiles(org)).filter((p) =>
    p.compliance?.campaigns?.some((c) => c.inherit),
  );
  const deleted = rows.filter((r) => r.status === "deleted").length;
  // Whichever is larger, in case a list ever leaves out what a profile inherits.
  const profiles = Math.max(inheriting.length, rows.length - deleted);
  const free = Math.max(0, CAMPAIGN_NUMBERS - numbers.length - profiles);
  return {
    ...{ organization: numbers.length, profiles, deleted, free },
    freeAtWorst: Math.max(0, free - deleted),
  };
}

/** What Sent says a US 10DLC number costs and how long it takes, as lines to print. */
export async function readTerms({
  org,
}: Pick<Operator, "org">): Promise<string[]> {
  const { number_types } = await org.tenDlc.getRules();
  const { fees, eta } = number_types.find((t) => t.type === "TEN_DLC") ?? {};
  const costs = (fees ?? []).map(
    ({ name, amount, period, interval, charge_on }) =>
      `Fee: ${name}: ${amount === null || amount === undefined ? "unknown" : `$${amount}`} ${interval && interval > 1 ? `every ${interval} ` : ""}${period} (charged on ${charge_on})`,
  );
  // An empty list isn't a promise that numbers are free.
  if (costs.length === 0)
    costs.push(
      "Fee: Sent lists none for a US 10DLC number. Ask before buying.",
    );
  const { value, max_value, unit } = eta ?? {};
  const length = [value, max_value].filter((n) => typeof n === "number");
  return [
    ...costs,
    `Time to go live: ${length.length > 0 ? `${[...new Set(length)].join(" to ")} ${unit}` : "Sent doesn't say"}.`,
  ];
}

async function allProfiles(org: SentClient): Promise<SenderProfile[]> {
  const found: SenderProfile[] = [];
  for (let page = 1; ; page++) {
    const { sender_profiles, pagination } = await org.senderProfiles.list({
      ...{ page, page_size: 100 },
    });
    found.push(...sender_profiles);
    if (!pagination?.has_more) return found;
  }
}

const findByName = async (org: SentClient, rowId: string) =>
  (await allProfiles(org)).find((p) => p.name === profileName(rowId));

// Filling ----------------------------------------------------------------

export interface FillResult {
  /** Ready for a tenant. */
  ready: number;
  waiting: { rowId: string; why: string }[];
}

/**
 * Bring `count` new profiles into the pool. Those an earlier run left unfinished count toward it,
 * so running the same command again doesn't buy more. Each costs money from the moment its
 * number is assigned. Run one at a time.
 */
export async function fillPool(
  op: Operator,
  options: PoolConfig & { count: number; waitMs: number },
): Promise<FillResult> {
  const { count, waitMs } = options;
  const problems = await campaignProblems(op, options);
  if (problems.length > 0) throw new Error(problems.join("\n"));

  await finishCreating(op);
  const unfinished = await rowsIn(op.db, "provisioning");
  const wanted = Math.max(0, count - unfinished.length);
  const { free, freeAtWorst } = await readSlots(op);
  if (wanted > free)
    throw new Error(
      `The campaign has room for ${free} more, and you asked for ${wanted}.`,
    );
  if (wanted > freeAtWorst)
    op.log(
      `Only ${freeAtWorst} slots are certain, because Sent may not have released the numbers of deleted profiles.`,
    );
  for (let made = 0; made < wanted; made++) {
    const [row] = await op.db.system((tx) =>
      tx
        .insert(senderProfiles)
        .values({ writeKey: `profile-${randomUUID()}`, createdAt: op.now() })
        .returning(),
    );
    await create(op, row!);
  }
  return waitForNumbers(op, waitMs);
}

/** Carry on with creates whose answer never came. */
async function finishCreating(op: Operator): Promise<void> {
  for (const row of await rowsIn(op.db, "creating")) {
    const left = await findByName(op.org, row.id);
    if (op.now().getTime() - row.createdAt.getTime() < REPLAY_MS) {
      const id = await create(op, row);
      // Nobody has seen a replay of this endpoint live, so notice if it made a second one.
      if (left && left.id !== id)
        op.log(
          `Sent made ${id} instead of repeating its answer. Delete ${left.id} by hand: its key is lost.`,
        );
    } else if (left) {
      await update(op.db, row.id, { status: "failed", sentProfileId: left.id });
      op.log(`Profile ${left.id} exists, but its key is lost.`);
    } else await forget(op.db, row.id);
  }
}

/** The key is shown once, so it is saved together with the ID before anything else happens. */
async function create(op: Operator, row: Row): Promise<string> {
  let created;
  try {
    created = await op.org.senderProfiles.create(createRequest(row.id), {
      idempotencyKey: row.writeKey,
    });
  } catch (error) {
    // Keep the row if an earlier try did work. Its answer can still be repeated.
    if (isRefusal(error) && !(await findByName(op.org, row.id)))
      await forget(op.db, row.id);
    throw error;
  }
  if (!created.api_key) {
    await update(op.db, row.id, {
      ...{ status: "failed", sentProfileId: created.id },
    });
    throw new Error(
      `Sent gave no key for profile ${created.id}. It can't be used. Run profiles:delete.`,
    );
  }
  await update(op.db, row.id, {
    ...{ status: "provisioning", sentProfileId: created.id },
    apiKey: op.vault.encrypt(created.api_key, profileKeyFor(row.id)),
  });
  op.log(`Created profile ${created.id}.`);
  return created.id;
}

/** Check on every profile without a number until they all have one or time runs out. */
async function waitForNumbers(
  op: Operator,
  waitMs: number,
): Promise<FillResult> {
  const deadline = op.now().getTime() + waitMs;
  let ready = 0;
  for (;;) {
    const waiting: FillResult["waiting"] = [];
    for (const row of await rowsIn(op.db, "provisioning")) {
      const why = await makeAvailable(op, row);
      if (why) waiting.push({ rowId: row.id, why });
      else ready += 1;
    }
    if (waiting.length === 0 || op.now().getTime() >= deadline)
      return { ready, waiting };
    await op.wait(POLL_MS);
  }
}

/**
 * Hand a profile to signup once it has a number and its own key can run an agent. Returns what
 * it still waits for, or undefined when it is ready.
 */
async function makeAvailable(
  op: Operator,
  row: Row,
): Promise<string | undefined> {
  try {
    const profile = await op.org.senderProfiles.get(row.sentProfileId!);
    const markets = profile.channels?.sms ?? [];
    const numbers = markets.flatMap((m) => m.numbers ?? []);
    const [only, ...others] = numbers;
    if (only?.status !== "ACTIVE" || !only.sender_value)
      return `Its number is ${only?.status ?? "missing"}. ${markets[0]?.reason_code ?? ""}`.trim();
    if (others.length > 0) return "It has more than one number.";
    if (op.protectedNumbers.includes(only.sender_value))
      return "It has a protected number.";

    const sent = op.connect(
      op.vault.decrypt(row.apiKey!, profileKeyFor(row.id)),
    );
    // One wrong key here would set up an agent on somebody else's account.
    const channels = await sent.channels.list();
    if (channels.customer_id !== row.sentProfileId)
      return "The key belongs to another profile.";
    const { ready, account_items } = await sent.agents.getPrerequisites();
    if (!ready)
      return `It can't run agents yet: ${(account_items ?? []).map((i) => i.name).join(", ")}.`;
    await update(op.db, row.id, {
      ...{ status: "available", phone: only.sender_value },
    });
    return undefined;
  } catch (error) {
    if (!(error instanceof SentApiError)) throw error;
    return `Sent refused: ${error.status} ${error.code ?? ""}`.trim();
  }
}

// Deleting ---------------------------------------------------------------

export interface DeleteResult {
  /** With `live: false`, the ones that would be. */
  deleted: string[];
  /** Left alone, and why. */
  refused: { sentProfileId: string; why: string }[];
}

/**
 * Delete the profiles that have cooled off, and the ones whose key was lost. Only those: each
 * must be in our table and carry the name we gave it. There is no way back.
 */
export async function deleteExpired(
  op: Operator,
  { live }: { live: boolean },
): Promise<DeleteResult> {
  const rows = await op.db.system((tx) =>
    tx
      .select()
      .from(senderProfiles)
      .where(
        and(
          isNotNull(senderProfiles.sentProfileId),
          or(
            eq(senderProfiles.status, "failed"),
            and(
              eq(senderProfiles.status, "cooling"),
              lte(senderProfiles.coolingUntil, op.now()),
            ),
          ),
        ),
      )
      .orderBy(asc(senderProfiles.createdAt)),
  );
  const result: DeleteResult = { deleted: [], refused: [] };
  for (const row of rows) {
    const id = row.sentProfileId!;
    // A lost answer to an earlier delete leaves nothing to find, which is as good as deleted.
    const profile = await op.org.senderProfiles
      .get(id)
      .catch((error: unknown) => {
        if (isMissing(error)) return undefined;
        throw error;
      });
    const why = profile && notOurs(op, row, profile);
    if (why) {
      result.refused.push({ sentProfileId: id, why });
      continue;
    }
    result.deleted.push(id);
    if (!live) continue;
    if (profile) await op.org.allowingDeletionOf(id).senderProfiles.delete(id);
    await update(op.db, row.id, {
      ...{ status: "deleted", apiKey: null, phone: null },
    });
    op.log(`Deleted profile ${id}.`);
  }
  return result;
}

function notOurs(
  { protectedNumbers }: Operator,
  row: Row,
  profile: SenderProfile,
): string | undefined {
  if (profile.name !== profileName(row.id))
    return "Its name isn't the one we gave it.";
  const numbers = (profile.channels?.sms ?? [])
    .flatMap((m) => m.numbers ?? [])
    .flatMap((n) => n.sender_value ?? []);
  if (numbers.some((n) => protectedNumbers.includes(n)))
    return "It has a protected number.";
  if (row.phone && numbers.some((n) => n !== row.phone))
    return "It has a number we don't know.";
  return undefined;
}

// Template ---------------------------------------------------------------

/** Save an agent as the organization's template, so every profile can start from it. */
export async function saveTemplate(
  { org }: Pick<Operator, "org">,
  { agentId, name }: { agentId: string; name: string },
): Promise<string> {
  const { items } = await org.agentTemplates.list();
  const earlier = items.filter((t) => t.source_agent_id === agentId).length;
  try {
    const { id, scope } = await org.agentTemplates.create(
      { agent_id: agentId, name },
      // The same until one is saved, so a retry can't save a second copy.
      { idempotencyKey: `template-${agentId}-${earlier}` },
    );
    if (scope !== "organization")
      throw new Error(
        `Saved ${id}, but its scope is ${scope}. Other Sender Profiles can't use it.`,
      );
    return id;
  } catch (error) {
    if (isMissing(error))
      throw new Error(
        "The organization's key can't see that agent. If it is on a Sender Profile, only that profile could use its template.",
      );
    if (error instanceof SentApiError && error.status === 409)
      throw new Error(
        "Sent is still writing that agent's definition. Finish or close its Composer chat, then try again.",
      );
    throw error;
  }
}

// Rows -------------------------------------------------------------------

const rowsOnSent = (db: Database) =>
  db.system((tx) =>
    tx
      .select({ status: senderProfiles.status })
      .from(senderProfiles)
      .where(isNotNull(senderProfiles.sentProfileId)),
  );

const rowsIn = (db: Database, status: Row["status"]) =>
  db.system((tx) =>
    tx
      .select()
      .from(senderProfiles)
      .where(eq(senderProfiles.status, status))
      .orderBy(asc(senderProfiles.createdAt)),
  );

const forget = (db: Database, rowId: string) =>
  db.system((tx) =>
    tx.delete(senderProfiles).where(eq(senderProfiles.id, rowId)),
  );

const update = (db: Database, rowId: string, change: Partial<Row>) =>
  db.system((tx) =>
    tx.update(senderProfiles).set(change).where(eq(senderProfiles.id, rowId)),
  );
