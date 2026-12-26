CREATE TABLE "sky_cost" (
	"user_id" text NOT NULL,
	"period" text NOT NULL,
	"nanos" bigint NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sky_cost_user_id_period_pk" PRIMARY KEY("user_id","period"),
	CONSTRAINT "sky_cost_nanos_check" CHECK ("sky_cost"."nanos" >= 0),
	CONSTRAINT "sky_cost_period_check" CHECK ("sky_cost"."period" ~ '^[0-9]{4}-[0-9]{2}$')
);
--> statement-breakpoint
ALTER TABLE "sky_cost" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "sky_cost" ADD CONSTRAINT "sky_cost_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;