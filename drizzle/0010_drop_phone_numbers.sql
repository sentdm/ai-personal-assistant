-- Written by hand: tenants on the old shared profile must be torn down first, by the version of
-- the app that still holds its key. After this the app can't reach their agents.
DO $$ BEGIN
	IF EXISTS (SELECT 1 FROM "agents" a WHERE a."status" = 'active' AND NOT EXISTS (
		SELECT 1 FROM "sender_profiles" p WHERE p."sent_profile_id" = a."sent_account_id"
	)) OR EXISTS (SELECT 1 FROM "phone_numbers" WHERE "status" IN ('reserved', 'assigned')) THEN
		RAISE EXCEPTION 'Tear down the tenants on the shared Sender Profile first, with the version that is deployed now.';
	END IF;
END $$;--> statement-breakpoint
DROP TABLE "phone_numbers" CASCADE;
