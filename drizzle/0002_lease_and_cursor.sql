ALTER TABLE "agents" ADD COLUMN "events_cursor" text;--> statement-breakpoint
ALTER TABLE "receipts" ADD COLUMN "lease_until" timestamp with time zone;