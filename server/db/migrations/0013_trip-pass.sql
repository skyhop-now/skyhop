CREATE TABLE "trip_pass" (
	"user_id" text PRIMARY KEY NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "trip_pass" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "trip_pass_order" (
	"polar_order_id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"purchased_at" timestamp with time zone NOT NULL,
	"refunded_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "trip_pass_order" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "trip_pass" ADD CONSTRAINT "trip_pass_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trip_pass_order" ADD CONSTRAINT "trip_pass_order_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "trip_pass_order_user_idx" ON "trip_pass_order" USING btree ("user_id");