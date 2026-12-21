CREATE TABLE "coldoutbox"."conversation_handoffs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"mailbox_id" uuid NOT NULL,
	"lead_id" uuid,
	"message_count" integer NOT NULL,
	"marked_by" uuid NOT NULL,
	"marked_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."notifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"severity" text NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"link" text,
	"mailbox_id" uuid,
	"dedupe_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"dismissed_at" timestamp with time zone,
	"dismissed_by" uuid,
	CONSTRAINT "notifications_dedupe_unique" UNIQUE("workspace_id","dedupe_key"),
	CONSTRAINT "notifications_kind_check" CHECK (kind in ('reply', 'mailbox_disconnected', 'send_uncertain', 'send_refused', 'safety_pause', 'safety_warning', 'sending_stopped')),
	CONSTRAINT "notifications_severity_check" CHECK ("coldoutbox"."notifications"."severity" in ('info', 'warning', 'urgent')),
	CONSTRAINT "notifications_text_check" CHECK (char_length("coldoutbox"."notifications"."title") <= 120 and char_length("coldoutbox"."notifications"."body") <= 300 and coalesce(char_length("coldoutbox"."notifications"."link"), 0) <= 300 and char_length("coldoutbox"."notifications"."dedupe_key") <= 200),
	CONSTRAINT "notifications_dismissed_check" CHECK (("coldoutbox"."notifications"."dismissed_at" is null) = ("coldoutbox"."notifications"."dismissed_by" is null))
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."opt_out_tokens" (
	"token_hash" text PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"email_hash" text NOT NULL,
	"intent_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"used_at" timestamp with time zone,
	CONSTRAINT "opt_out_tokens_hash_check" CHECK (token_hash ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "opt_out_tokens_email_check" CHECK (email_hash ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."outreach_claims" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"email_hash" text NOT NULL,
	"campaign_id" uuid NOT NULL,
	"lead_id" uuid NOT NULL,
	"claimed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"released_at" timestamp with time zone,
	"release_reason" text,
	CONSTRAINT "outreach_claims_hash_check" CHECK (email_hash ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "outreach_claims_release_check" CHECK (("coldoutbox"."outreach_claims"."released_at" is null) = ("coldoutbox"."outreach_claims"."release_reason" is null) and coalesce(char_length("coldoutbox"."outreach_claims"."release_reason"), 0) <= 60)
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."placement_test_addresses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"address" text NOT NULL,
	"added_by" uuid NOT NULL,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	"removed_at" timestamp with time zone,
	"removed_by" uuid,
	CONSTRAINT "placement_test_addresses_address_check" CHECK (char_length("coldoutbox"."placement_test_addresses"."address") between 3 and 254 and "coldoutbox"."placement_test_addresses"."address" = lower("coldoutbox"."placement_test_addresses"."address")),
	CONSTRAINT "placement_test_addresses_removed_check" CHECK (("coldoutbox"."placement_test_addresses"."removed_at" is null) = ("coldoutbox"."placement_test_addresses"."removed_by" is null))
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."placement_tests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"intent_id" uuid NOT NULL,
	"mailbox_id" uuid NOT NULL,
	"sender_domain" text NOT NULL,
	"address" text NOT NULL,
	"observed_folder" text,
	"test_provider" text,
	"observed_on" date,
	"spf" text,
	"dkim" text,
	"dmarc" text,
	"note" text,
	"observed_by" uuid,
	"observed_at" timestamp with time zone,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "placement_tests_observed_check" CHECK (("coldoutbox"."placement_tests"."observed_at" is null) = ("coldoutbox"."placement_tests"."observed_folder" is null)
      and ("coldoutbox"."placement_tests"."observed_folder" is null or "coldoutbox"."placement_tests"."observed_folder" in ('inbox', 'primary', 'other_tab', 'spam', 'not_found'))
      and coalesce("coldoutbox"."placement_tests"."spf", 'not_checked') in ('pass', 'fail', 'none', 'not_checked')
      and coalesce("coldoutbox"."placement_tests"."dkim", 'not_checked') in ('pass', 'fail', 'none', 'not_checked')
      and coalesce("coldoutbox"."placement_tests"."dmarc", 'not_checked') in ('pass', 'fail', 'none', 'not_checked')
      and coalesce(char_length("coldoutbox"."placement_tests"."note"), 0) <= 300 and coalesce(char_length("coldoutbox"."placement_tests"."test_provider"), 0) <= 40)
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."send_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"intent_id" uuid NOT NULL,
	"attempt_no" integer NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"outcome" text,
	"error_kind" text,
	"stop_version" bigint NOT NULL,
	"worker_id" uuid,
	CONSTRAINT "send_attempts_number_unique" UNIQUE("intent_id","attempt_no"),
	CONSTRAINT "send_attempts_outcome_check" CHECK (("coldoutbox"."send_attempts"."outcome" is null) = ("coldoutbox"."send_attempts"."finished_at" is null) and ("coldoutbox"."send_attempts"."outcome" is null or "coldoutbox"."send_attempts"."outcome" in ('accepted', 'refused', 'not_submitted', 'unknown'))),
	CONSTRAINT "send_attempts_error_check" CHECK (coalesce(char_length("coldoutbox"."send_attempts"."error_kind"), 0) <= 40)
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."send_intents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"campaign_id" uuid,
	"lead_id" uuid,
	"step" text,
	"operation_key" text,
	"requested_by" uuid,
	"mailbox_id" uuid NOT NULL,
	"sender_email" text NOT NULL,
	"sender_domain" text NOT NULL,
	"recipient_email" text NOT NULL,
	"email_hash" text NOT NULL,
	"company_key" text,
	"subject" text NOT NULL,
	"body" text NOT NULL,
	"fingerprint" text,
	"conversation_id" uuid,
	"provider_thread_id" text,
	"in_reply_to" text,
	"reference_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"reply_to_provider_message_id" text,
	"status" text NOT NULL,
	"reason" text,
	"due_at" timestamp with time zone,
	"reserved_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"pre_submit_failures" integer DEFAULT 0 NOT NULL,
	"submitted_at" timestamp with time zone,
	"accepted_at" timestamp with time zone,
	"sent_at" timestamp with time zone,
	"provider_message_id" text,
	"internet_message_id" text,
	"simulated" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "send_intents_workspace_id_unique" UNIQUE("workspace_id","id"),
	CONSTRAINT "send_intents_kind_check" CHECK (kind in ('campaign', 'reply', 'placement_test')),
	CONSTRAINT "send_intents_status_check" CHECK (status in ('waiting', 'scheduled', 'held', 'submitting', 'accepted', 'sent', 'unknown', 'failed', 'cancelled')),
	CONSTRAINT "send_intents_shape_check" CHECK (("coldoutbox"."send_intents"."kind" = 'campaign') = ("coldoutbox"."send_intents"."campaign_id" is not null and "coldoutbox"."send_intents"."lead_id" is not null and "coldoutbox"."send_intents"."step" is not null and "coldoutbox"."send_intents"."fingerprint" is not null)
      and ("coldoutbox"."send_intents"."kind" = 'campaign' or "coldoutbox"."send_intents"."operation_key" is not null)),
	CONSTRAINT "send_intents_step_check" CHECK ("coldoutbox"."send_intents"."step" is null or step in ('initial', 'follow_up_1', 'follow_up_2')),
	CONSTRAINT "send_intents_hash_check" CHECK (email_hash ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "send_intents_text_check" CHECK (char_length("coldoutbox"."send_intents"."subject") <= 300 and char_length("coldoutbox"."send_intents"."body") <= 12000
      and char_length("coldoutbox"."send_intents"."recipient_email") between 3 and 254 and char_length("coldoutbox"."send_intents"."sender_email") between 3 and 254
      and coalesce(char_length("coldoutbox"."send_intents"."reason"), 0) <= 60 and coalesce(char_length("coldoutbox"."send_intents"."operation_key"), 0) <= 128),
	CONSTRAINT "send_intents_counts_check" CHECK ("coldoutbox"."send_intents"."attempts" >= 0 and "coldoutbox"."send_intents"."pre_submit_failures" >= 0)
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."send_schedule" (
	"intent_id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"due_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."workspace_sending" (
	"workspace_id" uuid PRIMARY KEY NOT NULL,
	"stopped_at" timestamp with time zone,
	"stopped_by" uuid,
	"stop_note" text,
	"stop_version" bigint DEFAULT 0 NOT NULL,
	"resumed_at" timestamp with time zone,
	"resumed_by" uuid,
	"daily_limit" integer DEFAULT 2000 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_sending_limit_check" CHECK ("coldoutbox"."workspace_sending"."daily_limit" between 1 and 2000),
	CONSTRAINT "workspace_sending_note_check" CHECK ("coldoutbox"."workspace_sending"."stop_note" is null or char_length("coldoutbox"."workspace_sending"."stop_note") <= 300),
	CONSTRAINT "workspace_sending_version_check" CHECK ("coldoutbox"."workspace_sending"."stop_version" >= 0)
);
--> statement-breakpoint
ALTER TABLE "coldoutbox"."campaigns" ADD COLUMN "run_state" text DEFAULT 'not_launched' NOT NULL;--> statement-breakpoint
ALTER TABLE "coldoutbox"."campaigns" ADD COLUMN "launched_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "coldoutbox"."campaigns" ADD COLUMN "launched_by" uuid;--> statement-breakpoint
ALTER TABLE "coldoutbox"."campaigns" ADD COLUMN "paused_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "coldoutbox"."campaigns" ADD COLUMN "paused_by" uuid;--> statement-breakpoint
ALTER TABLE "coldoutbox"."campaigns" ADD COLUMN "pause_reason" text;--> statement-breakpoint
ALTER TABLE "coldoutbox"."campaigns" ADD COLUMN "safety_evidence" jsonb;--> statement-breakpoint
ALTER TABLE "coldoutbox"."campaigns" ADD COLUMN "gradual_frozen_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "coldoutbox"."campaigns" ADD COLUMN "finished_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "coldoutbox"."conversation_handoffs" ADD CONSTRAINT "conversation_handoffs_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."notifications" ADD CONSTRAINT "notifications_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."opt_out_tokens" ADD CONSTRAINT "opt_out_tokens_intent_fk" FOREIGN KEY ("workspace_id","intent_id") REFERENCES "coldoutbox"."send_intents"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."outreach_claims" ADD CONSTRAINT "outreach_claims_campaign_fk" FOREIGN KEY ("workspace_id","campaign_id") REFERENCES "coldoutbox"."campaigns"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."placement_test_addresses" ADD CONSTRAINT "placement_test_addresses_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."placement_tests" ADD CONSTRAINT "placement_tests_intent_fk" FOREIGN KEY ("workspace_id","intent_id") REFERENCES "coldoutbox"."send_intents"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."send_attempts" ADD CONSTRAINT "send_attempts_intent_fk" FOREIGN KEY ("workspace_id","intent_id") REFERENCES "coldoutbox"."send_intents"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."send_intents" ADD CONSTRAINT "send_intents_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."send_intents" ADD CONSTRAINT "send_intents_campaign_fk" FOREIGN KEY ("workspace_id","campaign_id") REFERENCES "coldoutbox"."campaigns"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."send_schedule" ADD CONSTRAINT "send_schedule_intent_fk" FOREIGN KEY ("workspace_id","intent_id") REFERENCES "coldoutbox"."send_intents"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."workspace_sending" ADD CONSTRAINT "workspace_sending_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "conversation_handoffs_conversation_idx" ON "coldoutbox"."conversation_handoffs" USING btree ("workspace_id","conversation_id");--> statement-breakpoint
CREATE INDEX "notifications_recent_idx" ON "coldoutbox"."notifications" USING btree ("workspace_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "outreach_claims_active_unique" ON "coldoutbox"."outreach_claims" USING btree ("workspace_id","email_hash") WHERE released_at is null;--> statement-breakpoint
CREATE INDEX "outreach_claims_campaign_idx" ON "coldoutbox"."outreach_claims" USING btree ("campaign_id","lead_id");--> statement-breakpoint
CREATE UNIQUE INDEX "placement_test_addresses_active_unique" ON "coldoutbox"."placement_test_addresses" USING btree ("workspace_id","address") WHERE removed_at is null;--> statement-breakpoint
CREATE INDEX "placement_tests_recent_idx" ON "coldoutbox"."placement_tests" USING btree ("workspace_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "send_attempts_open_unique" ON "coldoutbox"."send_attempts" USING btree ("intent_id") WHERE outcome is null;--> statement-breakpoint
CREATE UNIQUE INDEX "send_intents_step_unique" ON "coldoutbox"."send_intents" USING btree ("campaign_id","lead_id","step") WHERE kind = 'campaign';--> statement-breakpoint
CREATE UNIQUE INDEX "send_intents_operation_unique" ON "coldoutbox"."send_intents" USING btree ("workspace_id","operation_key") WHERE operation_key is not null;--> statement-breakpoint
CREATE INDEX "send_intents_reserved_idx" ON "coldoutbox"."send_intents" USING btree ("workspace_id","reserved_at") WHERE reserved_at is not null;--> statement-breakpoint
CREATE INDEX "send_intents_campaign_idx" ON "coldoutbox"."send_intents" USING btree ("campaign_id","status");--> statement-breakpoint
CREATE INDEX "send_intents_lead_idx" ON "coldoutbox"."send_intents" USING btree ("workspace_id","email_hash");--> statement-breakpoint
CREATE INDEX "send_intents_provider_idx" ON "coldoutbox"."send_intents" USING btree ("mailbox_id","provider_message_id");--> statement-breakpoint
CREATE INDEX "send_intents_open_idx" ON "coldoutbox"."send_intents" USING btree ("workspace_id","status") WHERE status in ('submitting', 'accepted', 'unknown');--> statement-breakpoint
CREATE INDEX "send_schedule_due_idx" ON "coldoutbox"."send_schedule" USING btree ("due_at");--> statement-breakpoint
ALTER TABLE "coldoutbox"."campaigns" ADD CONSTRAINT "campaigns_run_state_check" CHECK (run_state in ('not_launched', 'running', 'paused', 'cancelled', 'completed'));--> statement-breakpoint
ALTER TABLE "coldoutbox"."campaigns" ADD CONSTRAINT "campaigns_pause_check" CHECK (("coldoutbox"."campaigns"."run_state" = 'paused') = ("coldoutbox"."campaigns"."paused_at" is not null) and ("coldoutbox"."campaigns"."pause_reason" is null or "coldoutbox"."campaigns"."pause_reason" in ('manual', 'safety')));