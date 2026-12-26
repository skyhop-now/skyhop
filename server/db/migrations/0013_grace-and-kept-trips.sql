CREATE TABLE "kept_trip" (
	"user_id" text NOT NULL,
	"itinerary_id" text NOT NULL,
	"position" integer NOT NULL,
	CONSTRAINT "kept_trip_user_id_itinerary_id_pk" PRIMARY KEY("user_id","itinerary_id"),
	CONSTRAINT "kept_trip_position_check" CHECK ("kept_trip"."position" >= 0)
);
--> statement-breakpoint
ALTER TABLE "kept_trip" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "subscription" ADD COLUMN "ended_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "itinerary_host_id_key" ON "itinerary" USING btree ("user_id","id");--> statement-breakpoint
ALTER TABLE "kept_trip" ADD CONSTRAINT "kept_trip_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kept_trip" ADD CONSTRAINT "kept_trip_host_fk" FOREIGN KEY ("user_id","itinerary_id") REFERENCES "public"."itinerary"("user_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "kept_trip_position_key" ON "kept_trip" USING btree ("user_id","position");
