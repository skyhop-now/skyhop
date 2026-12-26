ALTER TABLE "sky_cost" DROP CONSTRAINT "sky_cost_period_check";--> statement-breakpoint
ALTER TABLE "sky_cost" ADD COLUMN "margin_alerted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "sky_cost" ADD CONSTRAINT "sky_cost_period_check" CHECK ("sky_cost"."period" ~ '^[0-9]{4}-[0-9]{2}$' or "sky_cost"."period" ~ '^pass:[A-Za-z0-9_-]{1,80}$');