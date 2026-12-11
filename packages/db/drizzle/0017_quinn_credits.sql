CREATE TABLE "credit_holds" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"credits" integer NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"route" text NOT NULL,
	"user_id" uuid,
	"released_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	CONSTRAINT "credit_holds_status_ck" CHECK ("credit_holds"."status" in ('active', 'settled', 'released')),
	CONSTRAINT "credit_holds_credits_ck" CHECK ("credit_holds"."credits" > 0)
);
--> statement-breakpoint
CREATE TABLE "credit_ledger" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"lot_id" uuid,
	"kind" text NOT NULL,
	"amount" integer NOT NULL,
	"message_id" uuid,
	"hold_id" uuid,
	"stripe_event_id" text,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "credit_ledger_kind_ck" CHECK ("credit_ledger"."kind" in ('grant', 'expire', 'usage', 'refund', 'chargeback', 'adjustment')),
	CONSTRAINT "credit_ledger_amount_ck" CHECK ("credit_ledger"."amount" <> 0)
);
--> statement-breakpoint
CREATE TABLE "credit_lots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"source" text NOT NULL,
	"granted" integer NOT NULL,
	"remaining" integer NOT NULL,
	"expires_at" timestamp with time zone,
	"stripe_ref" text,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "credit_lots_source_ck" CHECK ("credit_lots"."source" in ('plan', 'pack', 'adjustment')),
	CONSTRAINT "credit_lots_amounts_ck" CHECK ("credit_lots"."granted" > 0 and "credit_lots"."remaining" between 0 and "credit_lots"."granted")
);
--> statement-breakpoint
CREATE TABLE "quinn_conversations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"user_id" uuid,
	"entry_point" text NOT NULL,
	"title" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "quinn_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"seq" bigserial NOT NULL,
	"question_id" uuid NOT NULL,
	"role" text NOT NULL,
	"content" jsonb NOT NULL,
	"model" text,
	"stop_reason" text,
	"input_tokens" integer,
	"output_tokens" integer,
	"cache_read_tokens" integer,
	"cache_write_tokens" integer,
	"cost_micros" bigint,
	"credits" integer,
	"feedback" smallint,
	"feedback_note" text,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "quinn_messages_role_ck" CHECK ("quinn_messages"."role" in ('user', 'assistant')),
	CONSTRAINT "quinn_messages_feedback_ck" CHECK ("quinn_messages"."feedback" is null or "quinn_messages"."feedback" in (-1, 1))
);
--> statement-breakpoint
ALTER TABLE "credit_holds" ADD CONSTRAINT "credit_holds_org_id_orgs_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."orgs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_holds" ADD CONSTRAINT "credit_holds_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_ledger" ADD CONSTRAINT "credit_ledger_org_id_orgs_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."orgs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_ledger" ADD CONSTRAINT "credit_ledger_lot_id_credit_lots_id_fk" FOREIGN KEY ("lot_id") REFERENCES "public"."credit_lots"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_ledger" ADD CONSTRAINT "credit_ledger_message_id_quinn_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."quinn_messages"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_ledger" ADD CONSTRAINT "credit_ledger_hold_id_credit_holds_id_fk" FOREIGN KEY ("hold_id") REFERENCES "public"."credit_holds"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_lots" ADD CONSTRAINT "credit_lots_org_id_orgs_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."orgs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quinn_conversations" ADD CONSTRAINT "quinn_conversations_org_id_orgs_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."orgs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quinn_conversations" ADD CONSTRAINT "quinn_conversations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quinn_messages" ADD CONSTRAINT "quinn_messages_org_id_orgs_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."orgs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quinn_messages" ADD CONSTRAINT "quinn_messages_conversation_id_quinn_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."quinn_conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "credit_holds_active_idx" ON "credit_holds" USING btree ("org_id") WHERE status = 'active';--> statement-breakpoint
CREATE INDEX "credit_holds_stale_idx" ON "credit_holds" USING btree ("created_at") WHERE status = 'active';--> statement-breakpoint
CREATE INDEX "credit_ledger_org_idx" ON "credit_ledger" USING btree ("org_id","created_at");--> statement-breakpoint
CREATE INDEX "credit_ledger_lot_idx" ON "credit_ledger" USING btree ("lot_id");--> statement-breakpoint
CREATE INDEX "credit_lots_org_idx" ON "credit_lots" USING btree ("org_id","expires_at");--> statement-breakpoint
CREATE INDEX "quinn_conversations_org_user_idx" ON "quinn_conversations" USING btree ("org_id","user_id","updated_at");--> statement-breakpoint
CREATE INDEX "quinn_messages_conversation_idx" ON "quinn_messages" USING btree ("org_id","conversation_id","seq");--> statement-breakpoint
CREATE INDEX "quinn_messages_org_created_idx" ON "quinn_messages" USING btree ("org_id","created_at");