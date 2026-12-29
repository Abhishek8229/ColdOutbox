CREATE TABLE "coldoutbox"."import_rows" (
	"workspace_id" uuid NOT NULL,
	"import_id" uuid NOT NULL,
	"row_number" integer NOT NULL,
	"line" integer NOT NULL,
	"values" jsonb NOT NULL,
	"unreadable" boolean DEFAULT false NOT NULL,
	"outcome" text,
	"flags" jsonb,
	"problem" text,
	"lead_id" uuid,
	CONSTRAINT "import_rows_pkey" PRIMARY KEY("import_id","row_number")
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."imports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"file_name" text NOT NULL,
	"file_kind" text NOT NULL,
	"file_bytes" integer NOT NULL,
	"file_sha256" text NOT NULL,
	"encoding" text,
	"delimiter" text,
	"sheet_name" text,
	"sheet_names" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"notes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"headers" jsonb NOT NULL,
	"row_count" integer NOT NULL,
	"blank_rows" integer DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'uploaded' NOT NULL,
	"mapping" jsonb NOT NULL,
	"mapping_version" integer DEFAULT 1 NOT NULL,
	"retain_unmapped" boolean DEFAULT false NOT NULL,
	"options" jsonb,
	"summary" jsonb,
	"processed_rows" integer DEFAULT 0 NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"failure_message" text,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"confirmed_by" uuid,
	"confirmed_at" timestamp with time zone,
	"started_at" timestamp with time zone,
	"progress_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"rows_purged_at" timestamp with time zone,
	CONSTRAINT "imports_workspace_id_unique" UNIQUE("workspace_id","id"),
	CONSTRAINT "imports_status_check" CHECK (status in ('uploaded', 'queued', 'running', 'completed', 'failed', 'cancelled')),
	CONSTRAINT "imports_file_kind_check" CHECK ("coldoutbox"."imports"."file_kind" in ('csv', 'xlsx')),
	CONSTRAINT "imports_sha_check" CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "imports_counts_check" CHECK ("coldoutbox"."imports"."row_count" >= 0 and "coldoutbox"."imports"."processed_rows" between 0 and "coldoutbox"."imports"."row_count"),
	CONSTRAINT "imports_file_name_check" CHECK (char_length("coldoutbox"."imports"."file_name") between 1 and 200)
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."lead_source_rows" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"lead_id" uuid NOT NULL,
	"source_id" uuid,
	"import_id" uuid,
	"row_number" integer,
	"original_email" text NOT NULL,
	"source_record_id" text,
	"supplier_label" text,
	"supplier_class" text DEFAULT 'none' NOT NULL,
	"supplier_checked_on" date,
	"original_created_at" text,
	"original_updated_at" text,
	"history" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"retained" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	"added_by" uuid,
	CONSTRAINT "lead_source_rows_supplier_class_check" CHECK (supplier_class in ('valid', 'risky', 'invalid', 'pending', 'unknown', 'none'))
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."lead_tags" (
	"workspace_id" uuid NOT NULL,
	"lead_id" uuid NOT NULL,
	"tag_id" uuid NOT NULL,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lead_tags_pkey" PRIMARY KEY("lead_id","tag_id")
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."leads" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"email" text NOT NULL,
	"email_key" text NOT NULL,
	"email_hash" text NOT NULL,
	"email_domain" text NOT NULL,
	"first_name" text,
	"last_name" text,
	"full_name" text,
	"title" text,
	"company" text,
	"company_domain" text,
	"website" text,
	"linkedin_url" text,
	"linkedin_key" text,
	"phone" text,
	"location" text,
	"city" text,
	"region" text,
	"country" text,
	"industry" text,
	"company_size" text,
	"category" text,
	"notes" text,
	"priority" smallint DEFAULT 0 NOT NULL,
	"custom_fields" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"format_checked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"is_shared" boolean DEFAULT false NOT NULL,
	"is_disposable" boolean DEFAULT false NOT NULL,
	"disposable_list" text,
	"company_match" text DEFAULT 'unknown' NOT NULL,
	"company_key" text,
	"prior_state" text DEFAULT 'none' NOT NULL,
	"prior_emails_sent" smallint,
	"prior_initial_on" date,
	"prior_follow_up_1_on" date,
	"prior_follow_up_2_on" date,
	"prior_last_contact_on" date,
	"archived_at" timestamp with time zone,
	"archived_by" uuid,
	"created_via" text NOT NULL,
	"first_import_id" uuid,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"search_text" text GENERATED ALWAYS AS (lower(coalesce(email, '') || ' ' || coalesce(full_name, '') || ' ' || coalesce(company, '') || ' ' || coalesce(title, '') || ' ' || coalesce(company_domain, '') || ' ' || coalesce(city, '') || ' ' || coalesce(region, '') || ' ' || coalesce(country, '') || ' ' || coalesce(location, '') || ' ' || coalesce(category, '') || ' ' || coalesce(industry, ''))) STORED,
	CONSTRAINT "leads_workspace_id_unique" UNIQUE("workspace_id","id"),
	CONSTRAINT "leads_workspace_email_key_unique" UNIQUE("workspace_id","email_key"),
	CONSTRAINT "leads_priority_check" CHECK ("coldoutbox"."leads"."priority" between 0 and 3),
	CONSTRAINT "leads_email_hash_check" CHECK (email_hash ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "leads_email_check" CHECK (char_length("coldoutbox"."leads"."email") between 3 and 320 and position('@' in "coldoutbox"."leads"."email") > 1),
	CONSTRAINT "leads_company_match_check" CHECK (company_match in ('match', 'mismatch', 'personal', 'unknown')),
	CONSTRAINT "leads_prior_state_check" CHECK (prior_state in ('none', 'unclear', 'contacted', 'replied', 'interested', 'bounced', 'not_interested')),
	CONSTRAINT "leads_created_via_check" CHECK ("coldoutbox"."leads"."created_via" in ('import', 'manual')),
	CONSTRAINT "leads_notes_check" CHECK ("coldoutbox"."leads"."notes" is null or char_length("coldoutbox"."leads"."notes") <= 10000),
	CONSTRAINT "leads_custom_fields_check" CHECK (jsonb_typeof("coldoutbox"."leads"."custom_fields") = 'object'),
	CONSTRAINT "leads_prior_emails_check" CHECK ("coldoutbox"."leads"."prior_emails_sent" is null or "coldoutbox"."leads"."prior_emails_sent" between 0 and 3),
	CONSTRAINT "leads_prior_order_check" CHECK (("coldoutbox"."leads"."prior_follow_up_1_on" is null or "coldoutbox"."leads"."prior_initial_on" is null or "coldoutbox"."leads"."prior_follow_up_1_on" >= "coldoutbox"."leads"."prior_initial_on")
      and ("coldoutbox"."leads"."prior_follow_up_2_on" is null or "coldoutbox"."leads"."prior_follow_up_1_on" is null or "coldoutbox"."leads"."prior_follow_up_2_on" >= "coldoutbox"."leads"."prior_follow_up_1_on")
      and ("coldoutbox"."leads"."prior_follow_up_2_on" is null or "coldoutbox"."leads"."prior_initial_on" is null or "coldoutbox"."leads"."prior_follow_up_2_on" >= "coldoutbox"."leads"."prior_initial_on")
      and ("coldoutbox"."leads"."prior_follow_up_2_on" is null or "coldoutbox"."leads"."prior_emails_sent" is null or "coldoutbox"."leads"."prior_emails_sent" = 3)
      and ("coldoutbox"."leads"."prior_follow_up_1_on" is null or "coldoutbox"."leads"."prior_emails_sent" is null or "coldoutbox"."leads"."prior_emails_sent" >= 2))
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."sources" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"name_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "sources_workspace_id_unique" UNIQUE("workspace_id","id"),
	CONSTRAINT "sources_workspace_name_unique" UNIQUE("workspace_id","name_key"),
	CONSTRAINT "sources_name_check" CHECK (char_length("coldoutbox"."sources"."name") between 1 and 80)
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."suppressions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"email_hash" text NOT NULL,
	"reason" text NOT NULL,
	"note" text,
	"import_id" uuid,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"withdrawn_at" timestamp with time zone,
	"withdrawn_by" uuid,
	"withdrawn_note" text,
	CONSTRAINT "suppressions_hash_check" CHECK (email_hash ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "suppressions_reason_check" CHECK (reason in ('manual', 'imported_refusal')),
	CONSTRAINT "suppressions_note_check" CHECK ("coldoutbox"."suppressions"."note" is null or char_length("coldoutbox"."suppressions"."note") <= 300),
	CONSTRAINT "suppressions_withdrawn_check" CHECK (("coldoutbox"."suppressions"."withdrawn_at" is null) = ("coldoutbox"."suppressions"."withdrawn_by" is null) and ("coldoutbox"."suppressions"."withdrawn_at" is null or "coldoutbox"."suppressions"."reason" = 'manual'))
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."tags" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"name_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tags_workspace_id_unique" UNIQUE("workspace_id","id"),
	CONSTRAINT "tags_workspace_name_unique" UNIQUE("workspace_id","name_key"),
	CONSTRAINT "tags_name_check" CHECK (char_length("coldoutbox"."tags"."name") between 1 and 50)
);
--> statement-breakpoint
ALTER TABLE "coldoutbox"."activity_events" DROP CONSTRAINT "activity_events_subject_type_check";--> statement-breakpoint
ALTER TABLE "coldoutbox"."import_rows" ADD CONSTRAINT "import_rows_import_fk" FOREIGN KEY ("workspace_id","import_id") REFERENCES "coldoutbox"."imports"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."imports" ADD CONSTRAINT "imports_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."imports" ADD CONSTRAINT "imports_created_by_fk" FOREIGN KEY ("created_by") REFERENCES "coldoutbox"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."lead_source_rows" ADD CONSTRAINT "lead_source_rows_lead_fk" FOREIGN KEY ("workspace_id","lead_id") REFERENCES "coldoutbox"."leads"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."lead_source_rows" ADD CONSTRAINT "lead_source_rows_source_fk" FOREIGN KEY ("workspace_id","source_id") REFERENCES "coldoutbox"."sources"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."lead_source_rows" ADD CONSTRAINT "lead_source_rows_import_fk" FOREIGN KEY ("workspace_id","import_id") REFERENCES "coldoutbox"."imports"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."lead_tags" ADD CONSTRAINT "lead_tags_lead_fk" FOREIGN KEY ("workspace_id","lead_id") REFERENCES "coldoutbox"."leads"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."lead_tags" ADD CONSTRAINT "lead_tags_tag_fk" FOREIGN KEY ("workspace_id","tag_id") REFERENCES "coldoutbox"."tags"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."leads" ADD CONSTRAINT "leads_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."sources" ADD CONSTRAINT "sources_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."suppressions" ADD CONSTRAINT "suppressions_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."tags" ADD CONSTRAINT "tags_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "imports_workspace_created_idx" ON "coldoutbox"."imports" USING btree ("workspace_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "imports_workspace_sha_idx" ON "coldoutbox"."imports" USING btree ("workspace_id","file_sha256");--> statement-breakpoint
CREATE INDEX "lead_source_rows_lead_idx" ON "coldoutbox"."lead_source_rows" USING btree ("workspace_id","lead_id");--> statement-breakpoint
CREATE INDEX "lead_source_rows_import_idx" ON "coldoutbox"."lead_source_rows" USING btree ("workspace_id","import_id");--> statement-breakpoint
CREATE INDEX "lead_source_rows_source_idx" ON "coldoutbox"."lead_source_rows" USING btree ("workspace_id","source_id");--> statement-breakpoint
CREATE INDEX "lead_source_rows_supplier_idx" ON "coldoutbox"."lead_source_rows" USING btree ("workspace_id","supplier_class");--> statement-breakpoint
CREATE INDEX "lead_tags_tag_idx" ON "coldoutbox"."lead_tags" USING btree ("workspace_id","tag_id");--> statement-breakpoint
CREATE INDEX "leads_workspace_created_idx" ON "coldoutbox"."leads" USING btree ("workspace_id","created_at" DESC NULLS LAST,"id");--> statement-breakpoint
CREATE INDEX "leads_workspace_domain_idx" ON "coldoutbox"."leads" USING btree ("workspace_id","email_domain");--> statement-breakpoint
CREATE INDEX "leads_workspace_company_key_idx" ON "coldoutbox"."leads" USING btree ("workspace_id","company_key");--> statement-breakpoint
CREATE INDEX "leads_workspace_linkedin_idx" ON "coldoutbox"."leads" USING btree ("workspace_id","linkedin_key");--> statement-breakpoint
CREATE INDEX "leads_workspace_hash_idx" ON "coldoutbox"."leads" USING btree ("workspace_id","email_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "suppressions_active_unique" ON "coldoutbox"."suppressions" USING btree ("workspace_id","email_hash") WHERE withdrawn_at is null;--> statement-breakpoint
ALTER TABLE "coldoutbox"."activity_events" ADD CONSTRAINT "activity_events_subject_type_check" CHECK ("coldoutbox"."activity_events"."subject_type" in ('workspace', 'invitation', 'member', 'import', 'lead', 'leads', 'tag', 'source', 'list', 'stage', 'view'));