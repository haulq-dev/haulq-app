CREATE TABLE "quinn_nudge_dismissals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"nudge_id" text NOT NULL,
	"snoozed_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "quinn_nudge_dismissals_key" UNIQUE("org_id","user_id","nudge_id")
);
--> statement-breakpoint
ALTER TABLE "quinn_nudge_dismissals" ADD CONSTRAINT "quinn_nudge_dismissals_org_id_orgs_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."orgs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quinn_nudge_dismissals" ADD CONSTRAINT "quinn_nudge_dismissals_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;