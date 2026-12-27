import "server-only";
/**
 * Which addresses web_fetch may open.
 *
 * A hostile page can tell the agent to open an address with something private in it, and
 * whoever runs that site then reads it from their log. So the agent can't make up an address.
 * It can open only one that came up in this conversation, exactly as it was, plus a few fixed
 * ones. This is checked before the name is looked up, because a lookup leaks the name too.
 *
 * What is left: a page can list many links and have the agent choose between them, which gives
 * away a few bits at a time. MAX_PER_PAGE keeps that small.
 */
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { and, eq, lt } from "drizzle-orm";
import type { App } from "@/lib/app";
import type { Tx } from "@/lib/db/client";
import { seenAddresses } from "@/lib/db/schema";
import type { ToolContext } from "@/lib/mcp/registry";

export const MAX_PER_PAGE = 50;
const MAX_LENGTH = 2_000;
const REMEMBER_MS = 7 * 24 * 60 * 60 * 1000;
const POLL_MS = 100;

type Source = (typeof seenAddresses.$inferSelect)["source"];

/** Sites that take a value of the agent's choosing. Each one is limited to a harmless shape. */
const ALWAYS: ((url: URL) => boolean)[] = [
  // The weather for a city, in the daily brief. Letters only, so no codes or numbers.
  (url) =>
    url.origin === "https://wttr.in" &&
    url.search === "?format=3" &&
    /^\/[\p{L} +,.'-]{1,60}$/u.test(decoded(url.pathname)),
];

function decoded(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return "";
  }
}

/**
 * What makes two addresses the same: everything the site is told. http and https, a leading
 * www, a slash at the end and the part after # carry nothing the agent could choose.
 */
export function addressKey(raw: string): string | undefined {
  const url = raw.length <= MAX_LENGTH ? URL.parse(raw) : null;
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password)
    return undefined;
  const host = url.host.replace(/^www\./, "").replace(/\.(?=$|:)/, "");
  return `${host}${url.pathname.replace(/\/$/, "")}${url.search}`;
}

const hash = (key: string) => createHash("sha256").update(key).digest("hex");

const FULL = /\bhttps?:\/\/[^\s<>"'`]+/gi;
/** People leave out https:// when they text. Not after @, which is an email address. */
const TYPED =
  /(?<![@\w.-])(?:https?:\/\/)?(?:[a-z0-9-]{1,63}\.){1,8}[a-z]{2,24}(?::\d{1,5})?(?:[/?#][^\s<>"'`]*)?/gi;

/** The addresses written out in a text. */
export function addressesIn(
  text: string,
  options: { typed?: boolean } = {},
): string[] {
  const found = [
    ...(text.match(FULL) ?? []),
    ...((options.typed && text.match(TYPED)) || []),
  ];
  return found.map((match) => {
    const url = withoutPunctuation(match);
    return /^https?:\/\//i.test(url) ? url : `https://${url}`;
  });
}

/** Drops what belongs to the sentence, such as a full stop or a closing bracket. */
function withoutPunctuation(url: string): string {
  const end = /[.,;:!?*\])}]+$/.exec(url);
  if (!end) return url;
  // Some addresses do end in a bracket, such as /wiki/Mercury_(planet).
  const keep = url.includes("(") && end[0].startsWith(")") ? 1 : 0;
  return url.slice(0, end.index + keep);
}

/** Let web_fetch open these for the rest of the conversation, up to a week. */
export async function rememberAddresses(
  tx: Tx,
  where: { tenantId: string; instanceId: string; source: Source; now: Date },
  addresses: string[],
): Promise<void> {
  const { now, ...row } = where;
  const keys = new Set(
    addresses.map(addressKey).filter((k) => k !== undefined),
  );
  if (keys.size === 0) return;
  await tx
    .delete(seenAddresses)
    .where(lt(seenAddresses.seenAt, new Date(now.getTime() - REMEMBER_MS)));
  await tx
    .insert(seenAddresses)
    .values(
      [...keys].map((k) => ({ ...row, addressHash: hash(k), seenAt: now })),
    )
    .onConflictDoUpdate({
      target: [
        seenAddresses.tenantId,
        seenAddresses.instanceId,
        seenAddresses.addressHash,
      ],
      set: { seenAt: now },
    });
}

/** Whether the agent may open this address. Anything unreadable may not be opened. */
export async function mayOpen(
  { app, connection, instanceId, signal }: ToolContext,
  raw: string,
): Promise<boolean> {
  const key = addressKey(raw);
  if (!key) return false;
  if (ALWAYS.some((allows) => allows(new URL(raw)))) return true;
  // The owner's text reaches the agent and our webhook at about the same time.
  const deadline = performance.now() + app.limits.addressMs;
  for (;;) {
    if (await wasSeen(app, connection.tenantId, instanceId, key)) return true;
    if (performance.now() >= deadline || signal.aborted) return false;
    await sleep(POLL_MS);
  }
}

async function wasSeen(
  app: App,
  tenantId: string,
  instanceId: string,
  key: string,
): Promise<boolean> {
  const oldest = app.now().getTime() - REMEMBER_MS;
  const [row] = await app.db.tenant(tenantId, (tx) =>
    tx
      .select({ seenAt: seenAddresses.seenAt })
      .from(seenAddresses)
      .where(
        and(
          eq(seenAddresses.instanceId, instanceId),
          eq(seenAddresses.addressHash, hash(key)),
        ),
      ),
  );
  return row !== undefined && row.seenAt.getTime() >= oldest;
}
