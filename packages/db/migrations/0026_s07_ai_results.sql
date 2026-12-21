CREATE TABLE "coldoutbox"."ai_credentials" (
	"workspace_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"key_id" text NOT NULL,
	"sealed" "bytea" NOT NULL,
	"hint" text NOT NULL,
	"configured_by" uuid,
	"configured_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_status" text,
	"last_used_at" timestamp with time zone,
	CONSTRAINT "ai_credentials_pkey" PRIMARY KEY("workspace_id","provider"),
	CONSTRAINT "ai_credentials_provider_check" CHECK (provider in ('wiro')),
	CONSTRAINT "ai_credentials_size_check" CHECK (octet_length("coldoutbox"."ai_credentials"."sealed") <= 4096 and char_length("coldoutbox"."ai_credentials"."hint") <= 8 and coalesce(char_length("coldoutbox"."ai_credentials"."last_status"), 0) <= 40)
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."ai_settings" (
	"workspace_id" uuid PRIMARY KEY NOT NULL,
	"reply_suggestions" boolean DEFAULT false NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."ai_tasks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"payer" text NOT NULL,
	"provider" text NOT NULL,
	"model" text,
	"status" text DEFAULT 'queued' NOT NULL,
	"operation_key" text NOT NULL,
	"campaign_id" uuid,
	"lead_id" uuid,
	"step" text,
	"base_fingerprint" text,
	"message_id" uuid,
	"input_summary" jsonb,
	"provider_task_id" text,
	"result_subject" text,
	"result_body" text,
	"result_label" text,
	"cost_usd" text,
	"error_code" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"requested_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "ai_tasks_workspace_id_unique" UNIQUE("workspace_id","id"),
	CONSTRAINT "ai_tasks_kind_check" CHECK (kind in ('draft', 'reply_label')),
	CONSTRAINT "ai_tasks_status_check" CHECK (status in ('queued', 'running', 'submitted', 'succeeded', 'failed', 'unknown')),
	CONSTRAINT "ai_tasks_payer_check" CHECK (payer in ('simulated', 'personal_key')),
	CONSTRAINT "ai_tasks_step_check" CHECK ("coldoutbox"."ai_tasks"."step" is null or step in ('initial', 'follow_up_1', 'follow_up_2')),
	CONSTRAINT "ai_tasks_shape_check" CHECK (("coldoutbox"."ai_tasks"."kind" = 'draft') = ("coldoutbox"."ai_tasks"."campaign_id" is not null and "coldoutbox"."ai_tasks"."lead_id" is not null and "coldoutbox"."ai_tasks"."step" is not null)
      and ("coldoutbox"."ai_tasks"."kind" = 'reply_label') = ("coldoutbox"."ai_tasks"."message_id" is not null)),
	CONSTRAINT "ai_tasks_text_check" CHECK (char_length("coldoutbox"."ai_tasks"."operation_key") between 8 and 128 and char_length("coldoutbox"."ai_tasks"."provider") <= 40
      and coalesce(char_length("coldoutbox"."ai_tasks"."model"), 0) <= 120 and coalesce(char_length("coldoutbox"."ai_tasks"."provider_task_id"), 0) <= 120
      and coalesce(char_length("coldoutbox"."ai_tasks"."result_subject"), 0) <= 200 and coalesce(char_length("coldoutbox"."ai_tasks"."result_body"), 0) <= 12000
      and coalesce(char_length("coldoutbox"."ai_tasks"."error_code"), 0) <= 40 and coalesce(char_length("coldoutbox"."ai_tasks"."cost_usd"), 0) <= 30
      and ("coldoutbox"."ai_tasks"."result_label" is null or "coldoutbox"."ai_tasks"."result_label" in ('interested', 'negative', 'referral', 'uncertain'))
      and ("coldoutbox"."ai_tasks"."input_summary" is null or octet_length("coldoutbox"."ai_tasks"."input_summary"::text) <= 32768))
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."campaign_variant_assignments" (
	"workspace_id" uuid NOT NULL,
	"campaign_id" uuid NOT NULL,
	"experiment_id" uuid NOT NULL,
	"lead_id" uuid NOT NULL,
	"variant" text NOT NULL,
	"assigned_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "campaign_variant_assignments_pkey" PRIMARY KEY("campaign_id","experiment_id","lead_id"),
	CONSTRAINT "campaign_variant_assignments_variant_check" CHECK ("coldoutbox"."campaign_variant_assignments"."variant" in ('a', 'b'))
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."company_research" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"company_key" text NOT NULL,
	"company_name" text NOT NULL,
	"url" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"error_code" text,
	"page_title" text,
	"simulated" boolean DEFAULT false NOT NULL,
	"retrieved_at" timestamp with time zone,
	"requested_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "company_research_workspace_id_unique" UNIQUE("workspace_id","id"),
	CONSTRAINT "company_research_status_check" CHECK (status in ('queued', 'done', 'failed', 'unavailable')),
	CONSTRAINT "company_research_text_check" CHECK (char_length("coldoutbox"."company_research"."company_key") between 1 and 300 and char_length("coldoutbox"."company_research"."company_name") between 1 and 200
      and char_length("coldoutbox"."company_research"."url") between 9 and 500 and "coldoutbox"."company_research"."url" like 'https://%'
      and coalesce(char_length("coldoutbox"."company_research"."error_code"), 0) <= 40 and coalesce(char_length("coldoutbox"."company_research"."page_title"), 0) <= 200)
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."contact_outcomes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"lead_id" uuid NOT NULL,
	"campaign_id" uuid,
	"outcome" text NOT NULL,
	"note" text,
	"recorded_by" uuid NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"withdrawn_at" timestamp with time zone,
	"withdrawn_by" uuid,
	CONSTRAINT "contact_outcomes_outcome_check" CHECK (outcome in ('interested', 'referral', 'meeting', 'interview', 'offer', 'not_interested', 'other')),
	CONSTRAINT "contact_outcomes_text_check" CHECK (coalesce(char_length("coldoutbox"."contact_outcomes"."note"), 0) <= 300 and ("coldoutbox"."contact_outcomes"."withdrawn_at" is null) = ("coldoutbox"."contact_outcomes"."withdrawn_by" is null))
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."reply_labels" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"message_id" uuid NOT NULL,
	"mailbox_id" uuid NOT NULL,
	"lead_id" uuid,
	"label" text NOT NULL,
	"source" text NOT NULL,
	"ai_task_id" uuid,
	"set_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reply_labels_label_check" CHECK (label in ('interested', 'negative', 'referral', 'uncertain')),
	CONSTRAINT "reply_labels_source_check" CHECK (("coldoutbox"."reply_labels"."source" = 'person' and "coldoutbox"."reply_labels"."set_by" is not null) or ("coldoutbox"."reply_labels"."source" = 'suggestion' and "coldoutbox"."reply_labels"."ai_task_id" is not null))
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."research_facts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"research_id" uuid NOT NULL,
	"company_key" text NOT NULL,
	"text" text NOT NULL,
	"source_url" text NOT NULL,
	"retrieved_at" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	CONSTRAINT "research_facts_status_check" CHECK (status in ('pending', 'approved', 'rejected')),
	CONSTRAINT "research_facts_text_check" CHECK (char_length("coldoutbox"."research_facts"."text") between 1 and 400 and char_length("coldoutbox"."research_facts"."source_url") between 9 and 500
      and ("coldoutbox"."research_facts"."status" = 'pending') = ("coldoutbox"."research_facts"."decided_at" is null))
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."writing_samples" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"removed_at" timestamp with time zone,
	"removed_by" uuid,
	CONSTRAINT "writing_samples_workspace_id_unique" UNIQUE("workspace_id","id"),
	CONSTRAINT "writing_samples_text_check" CHECK (char_length("coldoutbox"."writing_samples"."title") <= 80 and char_length("coldoutbox"."writing_samples"."body") <= 6000
      and ("coldoutbox"."writing_samples"."removed_at" is null or ("coldoutbox"."writing_samples"."body" = '' and "coldoutbox"."writing_samples"."title" = ''))
      and ("coldoutbox"."writing_samples"."removed_at" is null) = ("coldoutbox"."writing_samples"."removed_by" is null))
);
--> statement-breakpoint
ALTER TABLE "coldoutbox"."campaign_draft_edits" ADD COLUMN "origin" text DEFAULT 'manual' NOT NULL;--> statement-breakpoint
ALTER TABLE "coldoutbox"."campaign_draft_edits" ADD COLUMN "ai_task_id" uuid;--> statement-breakpoint
ALTER TABLE "coldoutbox"."send_intents" ADD COLUMN "experiment_id" uuid;--> statement-breakpoint
ALTER TABLE "coldoutbox"."send_intents" ADD COLUMN "variant" text;--> statement-breakpoint
ALTER TABLE "coldoutbox"."ai_credentials" ADD CONSTRAINT "ai_credentials_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."ai_settings" ADD CONSTRAINT "ai_settings_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."ai_tasks" ADD CONSTRAINT "ai_tasks_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."campaign_variant_assignments" ADD CONSTRAINT "campaign_variant_assignments_campaign_fk" FOREIGN KEY ("workspace_id","campaign_id") REFERENCES "coldoutbox"."campaigns"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."company_research" ADD CONSTRAINT "company_research_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."contact_outcomes" ADD CONSTRAINT "contact_outcomes_lead_fk" FOREIGN KEY ("workspace_id","lead_id") REFERENCES "coldoutbox"."leads"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."contact_outcomes" ADD CONSTRAINT "contact_outcomes_campaign_fk" FOREIGN KEY ("workspace_id","campaign_id") REFERENCES "coldoutbox"."campaigns"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."reply_labels" ADD CONSTRAINT "reply_labels_message_fk" FOREIGN KEY ("workspace_id","message_id") REFERENCES "coldoutbox"."mail_messages"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."research_facts" ADD CONSTRAINT "research_facts_research_fk" FOREIGN KEY ("workspace_id","research_id") REFERENCES "coldoutbox"."company_research"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."writing_samples" ADD CONSTRAINT "writing_samples_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ai_tasks_operation_unique" ON "coldoutbox"."ai_tasks" USING btree ("workspace_id","operation_key");--> statement-breakpoint
CREATE UNIQUE INDEX "ai_tasks_open_draft_unique" ON "coldoutbox"."ai_tasks" USING btree ("campaign_id","lead_id","step") WHERE kind = 'draft' and status in ('queued', 'running', 'submitted');--> statement-breakpoint
CREATE UNIQUE INDEX "ai_tasks_open_label_unique" ON "coldoutbox"."ai_tasks" USING btree ("workspace_id","message_id") WHERE kind = 'reply_label' and status in ('queued', 'running', 'submitted');--> statement-breakpoint
CREATE INDEX "ai_tasks_draft_idx" ON "coldoutbox"."ai_tasks" USING btree ("campaign_id","lead_id","step","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "ai_tasks_recent_idx" ON "coldoutbox"."ai_tasks" USING btree ("workspace_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "company_research_company_idx" ON "coldoutbox"."company_research" USING btree ("workspace_id","company_key","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "contact_outcomes_lead_idx" ON "coldoutbox"."contact_outcomes" USING btree ("workspace_id","lead_id","recorded_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "contact_outcomes_campaign_idx" ON "coldoutbox"."contact_outcomes" USING btree ("workspace_id","campaign_id");--> statement-breakpoint
CREATE INDEX "reply_labels_message_idx" ON "coldoutbox"."reply_labels" USING btree ("workspace_id","message_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "reply_labels_lead_idx" ON "coldoutbox"."reply_labels" USING btree ("workspace_id","lead_id");--> statement-breakpoint
CREATE INDEX "research_facts_company_idx" ON "coldoutbox"."research_facts" USING btree ("workspace_id","company_key","status");--> statement-breakpoint
CREATE INDEX "writing_samples_workspace_idx" ON "coldoutbox"."writing_samples" USING btree ("workspace_id","created_at" DESC NULLS LAST);--> statement-breakpoint
ALTER TABLE "coldoutbox"."campaign_draft_edits" ADD CONSTRAINT "campaign_draft_edits_origin_check" CHECK (origin in ('manual', 'pasted', 'ai'));--> statement-breakpoint
ALTER TABLE "coldoutbox"."campaign_draft_edits" ADD CONSTRAINT "campaign_draft_edits_ai_check" CHECK (("coldoutbox"."campaign_draft_edits"."origin" = 'ai') = ("coldoutbox"."campaign_draft_edits"."ai_task_id" is not null));--> statement-breakpoint
ALTER TABLE "coldoutbox"."send_intents" ADD CONSTRAINT "send_intents_variant_check" CHECK (("coldoutbox"."send_intents"."variant" is null) = ("coldoutbox"."send_intents"."experiment_id" is null) and ("coldoutbox"."send_intents"."variant" is null or "coldoutbox"."send_intents"."variant" in ('a', 'b')));