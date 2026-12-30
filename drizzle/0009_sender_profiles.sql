CREATE TABLE "sender_profiles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"sent_profile_id" text,
	"api_key" text,
	"phone" text,
	"status" text DEFAULT 'creating' NOT NULL,
	"tenant_id" uuid,
	"write_key" text NOT NULL,
	"reserved_at" timestamp with time zone,
	"cooling_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sender_profiles_sent_profile_id_unique" UNIQUE("sent_profile_id"),
	CONSTRAINT "sender_profiles_phone_unique" UNIQUE("phone"),
	CONSTRAINT "sender_profiles_usable" CHECK (status not in ('available', 'reserved', 'assigned') or (sent_profile_id is not null and api_key is not null and phone is not null))
);
--> statement-breakpoint
ALTER TABLE "sender_profiles" ADD CONSTRAINT "sender_profiles_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "sender_profiles_one_per_tenant" ON "sender_profiles" USING btree ("tenant_id") WHERE status in ('reserved', 'assigned');--> statement-breakpoint
CREATE INDEX "sender_profiles_status" ON "sender_profiles" USING btree ("status","created_at");--> statement-breakpoint
-- Written by hand: the app's role reserves and releases profiles.
GRANT SELECT, INSERT, UPDATE, DELETE ON "sender_profiles" TO instinct_app;
