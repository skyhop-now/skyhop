ALTER TABLE "user" ADD COLUMN "must_confirm" boolean DEFAULT true NOT NULL;--> statement-breakpoint
-- Accounts from before this was asked are left alone: only new ones confirm their address before Sky answers.
UPDATE "user" SET "must_confirm" = false;