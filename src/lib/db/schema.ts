import "server-only";
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgPolicy,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

const id = () => uuid("id").primaryKey().defaultRandom();
const time = (name: string) => timestamp(name, { withTimezone: true });
const createdAt = () => time("created_at").notNull().defaultNow();

// Routing tables ---------------------------------------------------------
//
// These find the tenant, so they can't be hidden behind it. They hold IDs, hashes and
// encrypted secrets, never what a user said or saved.

// Better Auth tables (self-hosted D5 sign-in; routing/auth only, no tenant_id).

export const authUser = pgTable("auth_user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").notNull().default(false),
  image: text("image"),
  phoneNumber: text("phone_number").unique(),
  phoneNumberVerified: boolean("phone_number_verified")
    .notNull()
    .default(false),
  createdAt: createdAt(),
  updatedAt: time("updated_at").notNull().defaultNow(),
});

export const authSession = pgTable(
  "auth_session",
  {
    id: text("id").primaryKey(),
    expiresAt: time("expires_at").notNull(),
    token: text("token").notNull().unique(),
    createdAt: createdAt(),
    updatedAt: time("updated_at").notNull().defaultNow(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => authUser.id, { onDelete: "cascade" }),
  },
  (t) => [index("auth_session_user").on(t.userId)],
);

export const authAccount = pgTable(
  "auth_account",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => authUser.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: time("access_token_expires_at"),
    refreshTokenExpiresAt: time("refresh_token_expires_at"),
    scope: text("scope"),
    password: text("password"),
    createdAt: createdAt(),
    updatedAt: time("updated_at").notNull().defaultNow(),
  },
  (t) => [index("auth_account_user").on(t.userId)],
);

export const authVerification = pgTable(
  "auth_verification",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: time("expires_at").notNull(),
    createdAt: createdAt(),
    updatedAt: time("updated_at").notNull().defaultNow(),
  },
  (t) => [index("auth_verification_identifier").on(t.identifier)],
);

export const users = pgTable("users", {
  id: id(),
  /** Link to self-hosted Better Auth user, when signed up on the web. */
  authUserId: text("auth_user_id")
    .unique()
    .references(() => authUser.id, { onDelete: "set null" }),
  /** E.164, verified before the row is created. */
  phone: text("phone").notNull().unique(),
  name: text("name").notNull(),
  timeZone: text("time_zone").notNull().default("UTC"),
  status: text("status", { enum: ["active", "disabled"] })
    .notNull()
    .default("active"),
  createdAt: createdAt(),
});

export const workspaces = pgTable("workspaces", {
  id: id(),
  name: text("name").notNull(),
  createdAt: createdAt(),
});

/** One user in one workspace. Someone in two workspaces is two tenants and shares nothing. */
export const tenants = pgTable(
  "tenants",
  {
    id: id(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    status: text("status", { enum: ["active", "revoked"] })
      .notNull()
      .default("active"),
    createdAt: createdAt(),
  },
  (t) => [unique("tenants_user_workspace").on(t.userId, t.workspaceId)],
);

const tenantId = () =>
  uuid("tenant_id")
    .notNull()
    .references(() => tenants.id, { onDelete: "cascade" });

export const agents = pgTable(
  "agents",
  {
    id: id(),
    tenantId: tenantId(),
    /** The tenant's own Sender Profile. Match it together with the agent, never alone. */
    sentAccountId: text("sent_account_id").notNull(),
    sentAgentId: text("sent_agent_id").notNull(),
    ownerContactId: text("owner_contact_id"),
    ownerInstanceId: text("owner_instance_id"),
    /** Where to go on reading the owner's event log, which lists the oldest first. */
    eventsCursor: text("events_cursor"),
    /** Refuses private tools until this time after a stranger instance is seen or stopped (L1). */
    strangerCooldownUntil: time("stranger_cooldown_until"),
    /** Set when the owner's first text arrives. */
    linkedAt: time("linked_at"),
    tokenHash: text("token_hash").notNull().unique(),
    /** Encrypted by the vault. */
    webhookSecret: text("webhook_secret").notNull(),
    status: text("status", { enum: ["active", "disabled"] })
      .notNull()
      .default("active"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("agents_sent_ids").on(t.sentAccountId, t.sentAgentId),
    uniqueIndex("agents_one_active_per_tenant")
      .on(t.tenantId)
      .where(sql`status = 'active'`),
  ],
);

/** Which deliveries we have handled. Message text is never stored. */
export const webhookEvents = pgTable(
  "webhook_events",
  {
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    deliveryId: text("delivery_id").notNull(),
    event: text("event").notNull(),
    instanceId: text("instance_id"),
    receivedAt: time("received_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.agentId, t.deliveryId] })],
);

export const jobs = pgTable(
  "jobs",
  {
    id: id(),
    tenantId: tenantId(),
    kind: text("kind").notNull(),
    /** IDs only. Anything private stays in a tenant table and is read when the job runs. */
    payload: jsonb("payload")
      .$type<Record<string, string | number | boolean>>()
      .notNull(),
    /** Enqueuing the same key twice keeps the first job. */
    dedupeKey: text("dedupe_key").unique(),
    status: text("status", { enum: ["queued", "running", "done", "failed"] })
      .notNull()
      .default("queued"),
    runAt: time("run_at").notNull().defaultNow(),
    leaseUntil: time("lease_until"),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(5),
    /** An error name or code, never a message that could quote a user. */
    lastError: text("last_error"),
    createdAt: createdAt(),
    finishedAt: time("finished_at"),
  },
  (t) => [index("jobs_due").on(t.status, t.runAt)],
);

/**
 * How far setting up one agent has got. Each result is saved before the next step, so a crash
 * anywhere can be picked up again. It is read before the tenant is known, by its key.
 */
export const provisions = pgTable("provisions", {
  /** Names one agent to set up. Starting again with the same key resumes. */
  key: text("key").primaryKey(),
  tenantId: tenantId(),
  /** The number of the tenant's profile in `sender_profiles`, if it came from the pool. */
  senderNumber: text("sender_number"),
  /** Becomes the ID of the row in `agents`. */
  connectionId: uuid("connection_id").notNull().unique().defaultRandom(),
  /** Idempotency keys by step, saved before the request goes out. */
  writeKeys: jsonb("write_keys")
    .$type<Record<string, string>>()
    .notNull()
    .default({}),
  sentAgentId: text("sent_agent_id"),
  webhookId: text("webhook_id"),
  /** Both encrypted by the vault, and cleared at the end. */
  webhookSecret: text("webhook_secret"),
  mcpToken: text("mcp_token"),
  mcpServerId: text("mcp_server_id"),
  deployedAt: time("deployed_at"),
  finishedAt: time("finished_at"),
  createdAt: createdAt(),
});

/** What we have spent, or may have, with a paid service in one calendar month (UTC). */
export const providerSpend = pgTable(
  "provider_spend",
  {
    provider: text("provider").notNull(),
    /** Such as 2026-12. */
    month: text("month").notNull(),
    /** Millionths of a dollar. */
    micros: bigint("micros", { mode: "number" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.provider, t.month] })],
);

/**
 * Ready-made Sender Profiles, each with its own key and one 10DLC number, for one tenant each.
 * Operator scripts create and delete them. Signup only reserves one. A routing table: reserving
 * must see and lock every row.
 *
 * creating → provisioning → available → reserved → assigned → cooling → deleted, or `failed`
 * when the profile exists but its key was lost.
 */
export const senderProfiles = pgTable(
  "sender_profiles",
  {
    /** Also in the profile's name on Sent, which is how a lost one is found again. */
    id: id(),
    /** Null until Sent has answered. */
    sentProfileId: text("sent_profile_id").unique(),
    /** Encrypted by the vault. Sent shows it once, and nothing can replace it. */
    apiKey: text("api_key"),
    /** E.164. Null until Sent assigns it, and again once the profile is deleted. */
    phone: text("phone").unique(),
    status: text("status", {
      enum: [
        "creating",
        "provisioning",
        "available",
        "reserved",
        "assigned",
        "cooling",
        "deleted",
        "failed",
      ],
    })
      .notNull()
      .default("creating"),
    tenantId: uuid("tenant_id").references(() => tenants.id, {
      onDelete: "set null",
    }),
    /** The idempotency key of the create. Sent replays the answer, key and all, for 24 hours. */
    writeKey: text("write_key").notNull(),
    reservedAt: time("reserved_at"),
    coolingUntil: time("cooling_until"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("sender_profiles_one_per_tenant")
      .on(t.tenantId)
      .where(sql`status in ('reserved', 'assigned')`),
    index("sender_profiles_status").on(t.status, t.createdAt),
    // Nobody can be given a profile that couldn't send or be called.
    check(
      "sender_profiles_usable",
      sql`status not in ('available', 'reserved', 'assigned') or (sent_profile_id is not null and api_key is not null and phone is not null)`,
    ),
  ],
);

/** Signups recorded when no Sender Profile is free. */
export const waitlist = pgTable("waitlist", {
  id: id(),
  phone: text("phone").notNull().unique(),
  name: text("name").notNull(),
  timeZone: text("time_zone").notNull().default("America/New_York"),
  consentSmsAt: time("consent_sms_at").notNull(),
  consentVersion: text("consent_version"), // Unknown for pre-versioning entries.
  createdAt: createdAt(),
});

/** Signed-in web sessions for D6 approvals and account controls. Cookie holds raw token; DB holds SHA-256. */
export const sessions = pgTable(
  "sessions",
  {
    id: id(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: time("expires_at").notNull(),
    revokedAt: time("revoked_at"),
    createdAt: createdAt(),
  },
  (t) => [index("sessions_user").on(t.userId)],
);

/** Expiring download token index for generated files. Holds IDs and hash only; bytes stay under RLS. */
export const fileLinks = pgTable(
  "file_links",
  {
    fileId: uuid("file_id").primaryKey(),
    tenantId: tenantId(),
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: time("expires_at").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("file_links_expires").on(t.expiresAt)],
);

/** Staged agent definition releases (canary -> rolling -> completed, or paused / rolled_back). */
export const agentReleases = pgTable("agent_releases", {
  id: id(),
  versionTag: text("version_tag").notNull().unique(),
  definitionHash: text("definition_hash").notNull(),
  definition: jsonb("definition").notNull(),
  status: text("status", {
    enum: ["canary", "rolling", "paused", "completed", "rolled_back"],
  })
    .notNull()
    .default("canary"),
  canaryCount: integer("canary_count").notNull().default(2),
  createdAt: createdAt(),
  updatedAt: time("updated_at").notNull().defaultNow(),
});

/** Per-agent rollout progress and rollback snapshot for one release. */
export const agentRollouts = pgTable(
  "agent_rollouts",
  {
    releaseId: uuid("release_id")
      .notNull()
      .references(() => agentReleases.id, { onDelete: "cascade" }),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    status: text("status", {
      enum: ["pending", "upgraded", "rolled_back", "failed"],
    })
      .notNull()
      .default("pending"),
    previousDefinition: jsonb("previous_definition"),
    previousVersion: integer("previous_version"),
    newVersion: integer("new_version"),
    lastError: text("last_error"),
    updatedAt: time("updated_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.releaseId, t.agentId] })],
);

// Tenant tables ----------------------------------------------------------
//
// Row-level security lets a transaction see only the tenant named in `app.tenant_id`. With
// none set, nullif gives null, the comparison is never true and every query comes back empty.
// drizzle/0001 also forces the policies on the table owner.

const ownRow = sql`tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid`;
const ownRows = () =>
  pgPolicy("own_rows", {
    for: "all",
    to: "public",
    using: ownRow,
    withCheck: ownRow,
  });

export const memories = pgTable(
  "memories",
  {
    id: id(),
    tenantId: tenantId(),
    kind: text("kind", { enum: ["fact", "journal"] }).notNull(),
    text: text("text").notNull(),
    /** The owner's local day, for journal entries. */
    notedOn: date("noted_on"),
    createdAt: createdAt(),
  },
  (t) => [index("memories_tenant").on(t.tenantId, t.createdAt), ownRows()],
);

/** People the owner knows. Not Sent contacts. */
export const contacts = pgTable(
  "contacts",
  {
    id: id(),
    tenantId: tenantId(),
    name: text("name").notNull(),
    phone: text("phone"),
    email: text("email"),
    notes: text("notes"),
    createdAt: createdAt(),
    updatedAt: time("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("contacts_tenant_name").on(t.tenantId, sql`lower(${t.name})`),
    ownRows(),
  ],
);

/** An exact action waiting for approval, and what came of it. */
export const actions = pgTable(
  "actions",
  {
    id: id(),
    tenantId: tenantId(),
    tool: text("tool").notNull(),
    args: jsonb("args").notNull(),
    argsHash: text("args_hash").notNull(),
    summary: text("summary").notNull(),
    /** The existing thing it changes, if any. */
    target: text("target"),
    /** What the target looked like when the owner was asked. A change cancels the action. */
    targetVersion: text("target_version"),
    status: text("status", {
      enum: ["pending", "approved", "denied", "running", "done", "failed"],
    })
      .notNull()
      .default("pending"),
    result: text("result"),
    /** When the agent was told the result. If that doesn't happen, we wake it. */
    reportedAt: time("reported_at"),
    createdAt: createdAt(),
    updatedAt: time("updated_at").notNull().defaultNow(),
  },
  (t) => [index("actions_tenant").on(t.tenantId, t.createdAt), ownRows()],
);

/** Shares its ID with the action it approves. */
export const approvals = pgTable(
  "approvals",
  {
    id: uuid("id")
      .primaryKey()
      .references(() => actions.id, { onDelete: "cascade" }),
    tenantId: tenantId(),
    instanceId: text("instance_id").notNull(),
    code: text("code").notNull(),
    toolName: text("tool_name").notNull(),
    argsHash: text("args_hash").notNull(),
    summary: text("summary").notNull(),
    capabilities: text("capabilities").array().notNull(),
    amountUsd: numeric("amount_usd", { mode: "number" }),
    method: text("method", { enum: ["reply_code", "signed_in"] }).notNull(),
    status: text("status", {
      enum: ["pending", "approved", "denied", "expired"],
    }).notNull(),
    createdAt: time("created_at").notNull(),
    expiresAt: time("expires_at").notNull(),
  },
  (t) => [
    uniqueIndex("approvals_pending_code")
      .on(t.tenantId, t.code)
      .where(sql`status = 'pending'`),
    ownRows(),
  ],
);

/**
 * One row per write, saved before the write starts. Its ID is the write's idempotency key, so
 * a call repeated after a lost answer finishes the first attempt instead of making a second.
 */
export const receipts = pgTable(
  "receipts",
  {
    id: id(),
    tenantId: tenantId(),
    tool: text("tool").notNull(),
    argsHash: text("args_hash").notNull(),
    /** The order writes were claimed in. Two can share a timestamp. */
    seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity(),
    /** What was written to. A later write to the same thing means a match isn't a repeat. */
    target: text("target").notNull(),
    /** Null until the write finishes. */
    result: text("result"),
    /** While this is ahead, a call is still doing the write and a repeat must wait. */
    leaseUntil: time("lease_until"),
    undo: jsonb("undo"),
    undoneAt: time("undone_at"),
    createdAt: createdAt(),
  },
  (t) => [
    index("receipts_repeat").on(t.tenantId, t.tool, t.argsHash, t.createdAt),
    ownRows(),
  ],
);

export const reminders = pgTable(
  "reminders",
  {
    id: id(),
    tenantId: tenantId(),
    text: text("text").notNull(),
    /** Five fields. Null means it runs once. */
    cron: text("cron"),
    timeZone: text("time_zone").notNull(),
    /** Null once there is nothing left to run. */
    nextRunAt: time("next_run_at"),
    lastRunAt: time("last_run_at"),
    createdAt: createdAt(),
  },
  (t) => [index("reminders_tenant").on(t.tenantId), ownRows()],
);

/** A turn we asked Sent for. Its ID goes in the agent's context so it does the job once. */
export const wakes = pgTable(
  "wakes",
  {
    id: id(),
    tenantId: tenantId(),
    reminderId: uuid("reminder_id").references(() => reminders.id, {
      onDelete: "set null",
    }),
    instruction: text("instruction").notNull(),
    status: text("status", {
      enum: ["queued", "sending", "woken", "messaged", "silent", "failed"],
    })
      .notNull()
      .default("queued"),
    attempts: integer("attempts").notNull().default(0),
    wokenAt: time("woken_at"),
    turnId: text("turn_id"),
    /** Why nothing went out, from Sent's event log. */
    reason: text("reason"),
    createdAt: createdAt(),
  },
  (t) => [index("wakes_tenant").on(t.tenantId, t.createdAt), ownRows()],
);

/** Names, IDs and outcomes only. The app may add rows but not change or remove them. */
export const auditLog = pgTable(
  "audit_log",
  {
    id: bigint("id", { mode: "number" })
      .primaryKey()
      .generatedAlwaysAsIdentity(),
    tenantId: tenantId(),
    at: time("at").notNull().defaultNow(),
    event: text("event").notNull(),
    outcome: text("outcome").notNull(),
    reason: text("reason"),
    actionId: uuid("action_id"),
    instanceId: text("instance_id"),
    ms: integer("ms"),
  },
  (t) => [index("audit_log_tenant").on(t.tenantId, t.at), ownRows()],
);

/** The owner's sign-ins to outside services. */
export const credentials = pgTable(
  "credentials",
  {
    id: id(),
    tenantId: tenantId(),
    provider: text("provider", { enum: ["google"] }).notNull(),
    /** A refresh token, encrypted by the vault and bound to this tenant. */
    secret: text("secret").notNull(),
    /** What the owner agreed to. */
    scope: text("scope").notNull(),
    createdAt: createdAt(),
    updatedAt: time("updated_at").notNull().defaultNow(),
  },
  (t) => [
    unique("credentials_tenant_provider").on(t.tenantId, t.provider),
    ownRows(),
  ],
);

/**
 * Web addresses that came up in a conversation, so web_fetch may open them. Only hashes: an
 * address the owner texted is something they said.
 */
export const seenAddresses = pgTable(
  "seen_addresses",
  {
    id: id(),
    tenantId: tenantId(),
    instanceId: text("instance_id").notNull(),
    addressHash: text("address_hash").notNull(),
    source: text("source", { enum: ["search", "page", "owner"] }).notNull(),
    seenAt: time("seen_at").notNull(),
  },
  (t) => [
    unique("seen_addresses_once").on(t.tenantId, t.instanceId, t.addressHash),
    ownRows(),
  ],
);

/** Recorded messaging/voice consent per channel for compliance audits. */
export const consents = pgTable(
  "consents",
  {
    id: id(),
    tenantId: tenantId(),
    channel: text("channel", { enum: ["sms", "voice"] }).notNull(),
    version: text("version").notNull(),
    grantedAt: time("granted_at").notNull().defaultNow(),
    revokedAt: time("revoked_at"),
  },
  (t) => [index("consents_tenant").on(t.tenantId, t.channel), ownRows()],
);

/** Generated PDF files stored per tenant behind forced RLS and deleted on expiry or teardown. */
export const generatedFiles = pgTable(
  "generated_files",
  {
    id: id(),
    tenantId: tenantId(),
    writeId: uuid("write_id").notNull(),
    filename: text("filename").notNull(),
    mimeType: text("mime_type").notNull().default("application/pdf"),
    contentBase64: text("content_base64").notNull(),
    expiresAt: time("expires_at").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("generated_files_tenant_write").on(t.tenantId, t.writeId),
    index("generated_files_expires").on(t.expiresAt),
    ownRows(),
  ],
);

/** Per-tenant Composio connected accounts for Google Calendar and send-only Gmail. */
export const integrations = pgTable(
  "integrations",
  {
    id: id(),
    tenantId: tenantId(),
    toolkit: text("toolkit", { enum: ["googlecalendar", "gmail"] }).notNull(),
    authConfigId: text("auth_config_id").notNull(),
    connectedAccountId: text("connected_account_id").notNull(),
    status: text("status", {
      enum: ["pending", "active", "expired", "revoked"],
    })
      .notNull()
      .default("pending"),
    connectedAt: time("connected_at"),
    createdAt: createdAt(),
    updatedAt: time("updated_at").notNull().defaultNow(),
  },
  (t) => [
    unique("integrations_tenant_toolkit").on(t.tenantId, t.toolkit),
    index("integrations_tenant").on(t.tenantId),
    ownRows(),
  ],
);

/**
 * Per-tenant write journal for Composio-backed external writes (Calendar/Gmail).
 * Ensures duplicate-write and duplicate-send safety across retries and lost responses.
 */
export const providerWrites = pgTable(
  "provider_writes",
  {
    id: id(),
    tenantId: tenantId(),
    provider: text("provider", { enum: ["googlecalendar", "gmail"] }).notNull(),
    writeId: uuid("write_id").notNull(),
    status: text("status", { enum: ["in_flight", "done"] })
      .notNull()
      .default("in_flight"),
    externalId: text("external_id"),
    createdAt: createdAt(),
    updatedAt: time("updated_at").notNull().defaultNow(),
  },
  (t) => [
    unique("provider_writes_tenant_provider_write").on(
      t.tenantId,
      t.provider,
      t.writeId,
    ),
    index("provider_writes_tenant").on(t.tenantId),
    ownRows(),
  ],
);

// Fakes ------------------------------------------------------------------
// Stand-ins for Google Calendar and Gmail, for tests and local runs only.

export const fakeEvents = pgTable(
  "fake_events",
  {
    id: id(),
    tenantId: tenantId(),
    title: text("title").notNull(),
    startsAt: time("starts_at").notNull(),
    endsAt: time("ends_at").notNull(),
    location: text("location"),
    guests: text("guests").array().notNull().default([]),
    version: integer("version").notNull().default(1),
    cancelled: boolean("cancelled").notNull().default(false),
    /** Writes already applied, so running one again changes nothing. */
    appliedWrites: uuid("applied_writes").array().notNull().default([]),
  },
  (t) => [index("fake_events_tenant").on(t.tenantId, t.startsAt), ownRows()],
);

export const fakeEmails = pgTable(
  "fake_emails",
  {
    id: id(),
    tenantId: tenantId(),
    folder: text("folder", { enum: ["inbox", "sent"] }).notNull(),
    sender: text("sender").notNull(),
    recipients: text("recipients").array().notNull(),
    subject: text("subject").notNull(),
    body: text("body").notNull(),
    unread: boolean("unread").notNull().default(false),
    at: time("at").notNull().defaultNow(),
    writeId: uuid("write_id").unique(),
  },
  (t) => [index("fake_emails_tenant").on(t.tenantId, t.at), ownRows()],
);
