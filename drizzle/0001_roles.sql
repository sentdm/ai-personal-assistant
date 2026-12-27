-- Written by hand: Drizzle can't express FORCE or grants.

-- FORCE applies each policy to the table owner too. A test fails if a new tenant table
-- is missing it.
ALTER TABLE "memories" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "contacts" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "actions" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "approvals" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "receipts" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "reminders" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "wakes" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "audit_log" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "fake_events" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "fake_emails" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

-- The role the app connects as. It owns nothing and can't bypass a policy. Set its password
-- outside this file. Roles belong to the whole server, so another database may have made it.
DO $$ BEGIN
	CREATE ROLE instinct_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
END $$;--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO instinct_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO instinct_app;--> statement-breakpoint
REVOKE UPDATE, DELETE ON "audit_log" FROM instinct_app;
