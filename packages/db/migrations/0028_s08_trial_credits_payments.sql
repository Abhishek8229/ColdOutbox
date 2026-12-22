CREATE TABLE "coldoutbox"."ai_budget_days" (
	"day" date PRIMARY KEY NOT NULL,
	"reserved_micros" bigint DEFAULT 0 NOT NULL,
	"spent_micros" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "ai_budget_days_check" CHECK ("coldoutbox"."ai_budget_days"."reserved_micros" >= 0 and "coldoutbox"."ai_budget_days"."spent_micros" >= 0)
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."ai_budget_reservations" (
	"task_id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"pool" text NOT NULL,
	"day" date NOT NULL,
	"reserved_micros" bigint NOT NULL,
	"actual_micros" bigint,
	"state" text DEFAULT 'reserved' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone,
	CONSTRAINT "ai_budget_reservations_pool_check" CHECK (pool in ('trial', 'purchased')),
	CONSTRAINT "ai_budget_reservations_state_check" CHECK (state in ('reserved', 'running', 'held', 'settled', 'released')),
	CONSTRAINT "ai_budget_reservations_amount_check" CHECK ("coldoutbox"."ai_budget_reservations"."reserved_micros" > 0 and ("coldoutbox"."ai_budget_reservations"."actual_micros" is null or "coldoutbox"."ai_budget_reservations"."actual_micros" >= 0))
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."ai_budget_totals" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"trial_committed_micros" bigint DEFAULT 0 NOT NULL,
	"trial_reserved_micros" bigint DEFAULT 0 NOT NULL,
	"trial_spent_micros" bigint DEFAULT 0 NOT NULL,
	"paid_reserved_micros" bigint DEFAULT 0 NOT NULL,
	"paid_spent_micros" bigint DEFAULT 0 NOT NULL,
	"in_flight" integer DEFAULT 0 NOT NULL,
	"trial_grants" integer DEFAULT 0 NOT NULL,
	"over_max_events" integer DEFAULT 0 NOT NULL,
	"paused" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_budget_totals_check" CHECK ("coldoutbox"."ai_budget_totals"."id" = 1 and "coldoutbox"."ai_budget_totals"."trial_committed_micros" >= 0 and "coldoutbox"."ai_budget_totals"."trial_reserved_micros" >= 0
      and "coldoutbox"."ai_budget_totals"."trial_spent_micros" >= 0 and "coldoutbox"."ai_budget_totals"."paid_reserved_micros" >= 0 and "coldoutbox"."ai_budget_totals"."paid_spent_micros" >= 0
      and "coldoutbox"."ai_budget_totals"."in_flight" >= 0 and "coldoutbox"."ai_budget_totals"."trial_grants" >= 0 and "coldoutbox"."ai_budget_totals"."over_max_events" >= 0)
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."credit_balances" (
	"workspace_id" uuid NOT NULL,
	"pool" text NOT NULL,
	"available" integer DEFAULT 0 NOT NULL,
	"reserved" integer DEFAULT 0 NOT NULL,
	"frozen" integer DEFAULT 0 NOT NULL,
	"consumed" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "credit_balances_pkey" PRIMARY KEY("workspace_id","pool"),
	CONSTRAINT "credit_balances_pool_check" CHECK (pool in ('trial', 'purchased')),
	CONSTRAINT "credit_balances_non_negative_check" CHECK ("coldoutbox"."credit_balances"."available" >= 0 and "coldoutbox"."credit_balances"."reserved" >= 0 and "coldoutbox"."credit_balances"."frozen" >= 0 and "coldoutbox"."credit_balances"."consumed" >= 0)
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."credit_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"pool" text NOT NULL,
	"kind" text NOT NULL,
	"units" integer NOT NULL,
	"entry_key" text NOT NULL,
	"ai_task_id" uuid,
	"order_id" uuid,
	"reverses_entry_id" uuid,
	"available_after" integer NOT NULL,
	"reserved_after" integer NOT NULL,
	"frozen_after" integer NOT NULL,
	"actor_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "credit_entries_pool_check" CHECK (pool in ('trial', 'purchased')),
	CONSTRAINT "credit_entries_kind_check" CHECK (kind in ('grant', 'purchase', 'reserve', 'release', 'consume', 'refund', 'freeze', 'unfreeze', 'dispute_loss')),
	CONSTRAINT "credit_entries_shape_check" CHECK ("coldoutbox"."credit_entries"."units" between 1 and 100000 and char_length("coldoutbox"."credit_entries"."entry_key") between 3 and 160
      and "coldoutbox"."credit_entries"."available_after" >= 0 and "coldoutbox"."credit_entries"."reserved_after" >= 0 and "coldoutbox"."credit_entries"."frozen_after" >= 0
      and ("coldoutbox"."credit_entries"."kind" not in ('reserve', 'release', 'consume') or "coldoutbox"."credit_entries"."ai_task_id" is not null)
      and ("coldoutbox"."credit_entries"."kind" not in ('purchase', 'refund', 'freeze', 'unfreeze', 'dispute_loss') or "coldoutbox"."credit_entries"."order_id" is not null))
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."payment_disputes" (
	"workspace_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"provider_dispute_id" text NOT NULL,
	"amount_minor" bigint NOT NULL,
	"status" text NOT NULL,
	"units_frozen" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_disputes_pkey" PRIMARY KEY("provider","provider_dispute_id"),
	CONSTRAINT "payment_disputes_shape_check" CHECK ("coldoutbox"."payment_disputes"."status" in ('reported', 'open', 'won', 'lost', 'closed') and "coldoutbox"."payment_disputes"."amount_minor" >= 0
      and "coldoutbox"."payment_disputes"."units_frozen" >= 0 and char_length("coldoutbox"."payment_disputes"."provider_dispute_id") <= 120)
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."payment_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"event_id" text NOT NULL,
	"event_type" text NOT NULL,
	"outcome" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_events_text_check" CHECK (char_length("coldoutbox"."payment_events"."event_id") between 1 and 120 and char_length("coldoutbox"."payment_events"."event_type") <= 60 and char_length("coldoutbox"."payment_events"."outcome") <= 40)
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."payment_orders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"operation_key" text NOT NULL,
	"pack_id" text NOT NULL,
	"units" integer NOT NULL,
	"amount_minor" bigint NOT NULL,
	"currency" text NOT NULL,
	"provider" text NOT NULL,
	"environment" text NOT NULL,
	"merchant_id" text,
	"provider_checkout_id" text,
	"checkout_url" text,
	"status" text DEFAULT 'creating' NOT NULL,
	"review_reason" text,
	"provider_payment_id" text,
	"receipt_number" text,
	"last_attempt_failed" boolean DEFAULT false NOT NULL,
	"refunded_minor" bigint DEFAULT 0 NOT NULL,
	"refunded_units" integer DEFAULT 0 NOT NULL,
	"unrecovered_units" integer DEFAULT 0 NOT NULL,
	"dispute_state" text DEFAULT 'none' NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"paid_at" timestamp with time zone,
	"checked_at" timestamp with time zone,
	CONSTRAINT "payment_orders_workspace_id_unique" UNIQUE("workspace_id","id"),
	CONSTRAINT "payment_orders_provider_check" CHECK (provider in ('simulated', 'razorpay')),
	CONSTRAINT "payment_orders_status_check" CHECK (status in ('creating', 'pending', 'paid', 'failed', 'cancelled', 'expired', 'refunded', 'review')),
	CONSTRAINT "payment_orders_dispute_check" CHECK (dispute_state in ('none', 'open', 'won', 'lost')),
	CONSTRAINT "payment_orders_shape_check" CHECK ("coldoutbox"."payment_orders"."environment" in ('test', 'live') and "coldoutbox"."payment_orders"."units" between 1 and 10000
      and "coldoutbox"."payment_orders"."amount_minor" between 1 and 100000000 and "coldoutbox"."payment_orders"."currency" ~ '^[A-Z]{3}$'
      and char_length("coldoutbox"."payment_orders"."operation_key") between 8 and 128 and char_length("coldoutbox"."payment_orders"."pack_id") <= 40
      and coalesce(char_length("coldoutbox"."payment_orders"."provider_checkout_id"), 0) <= 120 and coalesce(char_length("coldoutbox"."payment_orders"."provider_payment_id"), 0) <= 120
      and coalesce(char_length("coldoutbox"."payment_orders"."checkout_url"), 0) <= 500 and coalesce(char_length("coldoutbox"."payment_orders"."merchant_id"), 0) <= 60
      and coalesce(char_length("coldoutbox"."payment_orders"."review_reason"), 0) <= 40 and coalesce(char_length("coldoutbox"."payment_orders"."receipt_number"), 0) <= 40
      and "coldoutbox"."payment_orders"."refunded_minor" between 0 and "coldoutbox"."payment_orders"."amount_minor" and "coldoutbox"."payment_orders"."refunded_units" >= 0 and "coldoutbox"."payment_orders"."unrecovered_units" >= 0
      and ("coldoutbox"."payment_orders"."status" <> 'paid' or "coldoutbox"."payment_orders"."receipt_number" is not null))
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."payment_refunds" (
	"workspace_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"provider_refund_id" text NOT NULL,
	"amount_minor" bigint NOT NULL,
	"units_reversed" integer NOT NULL,
	"units_unrecovered" integer NOT NULL,
	"entry_id" uuid,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_refunds_pkey" PRIMARY KEY("provider","provider_refund_id"),
	CONSTRAINT "payment_refunds_shape_check" CHECK ("coldoutbox"."payment_refunds"."amount_minor" > 0 and "coldoutbox"."payment_refunds"."units_reversed" >= 0 and "coldoutbox"."payment_refunds"."units_unrecovered" >= 0 and char_length("coldoutbox"."payment_refunds"."provider_refund_id") <= 120)
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."trial_grants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"identity_key" text NOT NULL,
	"network_key" text,
	"network_expires_at" timestamp with time zone,
	"user_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"units" smallint NOT NULL,
	"committed_micros" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "trial_grants_keys_check" CHECK (identity_key ~ '^[0-9a-f]{64}$' and ("coldoutbox"."trial_grants"."network_key" is null or network_key ~ '^[0-9a-f]{64}$')
      and ("coldoutbox"."trial_grants"."network_key" is null) = ("coldoutbox"."trial_grants"."network_expires_at" is null) and "coldoutbox"."trial_grants"."units" between 1 and 100
      and "coldoutbox"."trial_grants"."committed_micros" >= 0)
);
--> statement-breakpoint
ALTER TABLE "coldoutbox"."ai_tasks" DROP CONSTRAINT "ai_tasks_payer_check";--> statement-breakpoint
ALTER TABLE "coldoutbox"."ai_tasks" ADD COLUMN "units" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "coldoutbox"."ai_tasks" ADD COLUMN "regenerate" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "coldoutbox"."credit_balances" ADD CONSTRAINT "credit_balances_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."credit_entries" ADD CONSTRAINT "credit_entries_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."payment_disputes" ADD CONSTRAINT "payment_disputes_order_fk" FOREIGN KEY ("workspace_id","order_id") REFERENCES "coldoutbox"."payment_orders"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."payment_events" ADD CONSTRAINT "payment_events_order_fk" FOREIGN KEY ("workspace_id","order_id") REFERENCES "coldoutbox"."payment_orders"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."payment_orders" ADD CONSTRAINT "payment_orders_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."payment_refunds" ADD CONSTRAINT "payment_refunds_order_fk" FOREIGN KEY ("workspace_id","order_id") REFERENCES "coldoutbox"."payment_orders"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."trial_grants" ADD CONSTRAINT "trial_grants_user_fk" FOREIGN KEY ("user_id") REFERENCES "coldoutbox"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."trial_grants" ADD CONSTRAINT "trial_grants_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_budget_reservations_user_day_idx" ON "coldoutbox"."ai_budget_reservations" USING btree ("user_id","day");--> statement-breakpoint
CREATE INDEX "ai_budget_reservations_open_idx" ON "coldoutbox"."ai_budget_reservations" USING btree ("state") WHERE state in ('reserved', 'running', 'held');--> statement-breakpoint
CREATE UNIQUE INDEX "credit_entries_key_unique" ON "coldoutbox"."credit_entries" USING btree ("workspace_id","entry_key");--> statement-breakpoint
CREATE INDEX "credit_entries_recent_idx" ON "coldoutbox"."credit_entries" USING btree ("workspace_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "credit_entries_task_idx" ON "coldoutbox"."credit_entries" USING btree ("workspace_id","ai_task_id");--> statement-breakpoint
CREATE INDEX "credit_entries_order_idx" ON "coldoutbox"."credit_entries" USING btree ("workspace_id","order_id");--> statement-breakpoint
CREATE INDEX "payment_disputes_order_idx" ON "coldoutbox"."payment_disputes" USING btree ("workspace_id","order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_events_event_unique" ON "coldoutbox"."payment_events" USING btree ("provider","event_id");--> statement-breakpoint
CREATE INDEX "payment_events_order_idx" ON "coldoutbox"."payment_events" USING btree ("workspace_id","order_id","received_at");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_orders_operation_unique" ON "coldoutbox"."payment_orders" USING btree ("workspace_id","operation_key");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_orders_checkout_unique" ON "coldoutbox"."payment_orders" USING btree ("provider","provider_checkout_id") WHERE provider_checkout_id is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "payment_orders_payment_unique" ON "coldoutbox"."payment_orders" USING btree ("provider","provider_payment_id") WHERE provider_payment_id is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "payment_orders_receipt_unique" ON "coldoutbox"."payment_orders" USING btree ("receipt_number") WHERE receipt_number is not null;--> statement-breakpoint
CREATE INDEX "payment_orders_recent_idx" ON "coldoutbox"."payment_orders" USING btree ("workspace_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "payment_refunds_order_idx" ON "coldoutbox"."payment_refunds" USING btree ("workspace_id","order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "trial_grants_identity_unique" ON "coldoutbox"."trial_grants" USING btree ("identity_key");--> statement-breakpoint
CREATE UNIQUE INDEX "trial_grants_user_unique" ON "coldoutbox"."trial_grants" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "trial_grants_network_unique" ON "coldoutbox"."trial_grants" USING btree ("network_key") WHERE network_key is not null;--> statement-breakpoint
ALTER TABLE "coldoutbox"."ai_tasks" ADD CONSTRAINT "ai_tasks_units_check" CHECK ("coldoutbox"."ai_tasks"."units" = case when "coldoutbox"."ai_tasks"."payer" in ('hosted_trial', 'purchased') then 1 else 0 end);--> statement-breakpoint
ALTER TABLE "coldoutbox"."ai_tasks" ADD CONSTRAINT "ai_tasks_payer_check" CHECK (payer in ('simulated', 'personal_key', 'hosted_trial', 'purchased'));