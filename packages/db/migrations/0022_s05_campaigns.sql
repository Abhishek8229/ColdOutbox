CREATE TABLE "coldoutbox"."campaign_acknowledgments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"campaign_id" uuid NOT NULL,
	"step" text NOT NULL,
	"lead_id" uuid,
	"fingerprint" text NOT NULL,
	"code" text NOT NULL,
	"acknowledged_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "campaign_acknowledgments_step_check" CHECK (step in ('initial', 'follow_up_1', 'follow_up_2')),
	CONSTRAINT "campaign_acknowledgments_fingerprint_check" CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "campaign_acknowledgments_code_check" CHECK (char_length("coldoutbox"."campaign_acknowledgments"."code") between 1 and 40)
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."campaign_decisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"campaign_id" uuid NOT NULL,
	"scope" text NOT NULL,
	"decision" text NOT NULL,
	"mode" text NOT NULL,
	"seq" bigint NOT NULL,
	"revision" integer NOT NULL,
	"fingerprint" text NOT NULL,
	"lead_id" uuid,
	"step" text,
	"batch_id" uuid,
	"sender_email" text,
	"recipient_email" text,
	"subject" text,
	"body" text,
	"audience_count" integer,
	"note" text,
	"decided_by" uuid NOT NULL,
	"decided_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "campaign_decisions_scope_check" CHECK ("coldoutbox"."campaign_decisions"."scope" in ('message', 'plan')),
	CONSTRAINT "campaign_decisions_decision_check" CHECK ("coldoutbox"."campaign_decisions"."decision" in ('approved', 'rejected')),
	CONSTRAINT "campaign_decisions_mode_check" CHECK (mode in ('individual', 'batch', 'campaign')),
	CONSTRAINT "campaign_decisions_fingerprint_check" CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "campaign_decisions_shape_check" CHECK (("coldoutbox"."campaign_decisions"."scope" = 'plan' and "coldoutbox"."campaign_decisions"."lead_id" is null and "coldoutbox"."campaign_decisions"."step" is null)
      or ("coldoutbox"."campaign_decisions"."scope" = 'message' and "coldoutbox"."campaign_decisions"."lead_id" is not null and "coldoutbox"."campaign_decisions"."step" is not null
          and "coldoutbox"."campaign_decisions"."subject" is not null and "coldoutbox"."campaign_decisions"."body" is not null and "coldoutbox"."campaign_decisions"."sender_email" is not null
          and "coldoutbox"."campaign_decisions"."recipient_email" is not null)),
	CONSTRAINT "campaign_decisions_step_check" CHECK ("coldoutbox"."campaign_decisions"."step" is null or step in ('initial', 'follow_up_1', 'follow_up_2')),
	CONSTRAINT "campaign_decisions_note_check" CHECK ("coldoutbox"."campaign_decisions"."note" is null or char_length("coldoutbox"."campaign_decisions"."note") <= 300)
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."campaign_draft_edits" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"campaign_id" uuid NOT NULL,
	"lead_id" uuid NOT NULL,
	"step" text NOT NULL,
	"subject" text NOT NULL,
	"body" text NOT NULL,
	"reverted" boolean DEFAULT false NOT NULL,
	"seq" bigint NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "campaign_draft_edits_step_check" CHECK (step in ('initial', 'follow_up_1', 'follow_up_2')),
	CONSTRAINT "campaign_draft_edits_text_check" CHECK (char_length("coldoutbox"."campaign_draft_edits"."subject") <= 200 and char_length("coldoutbox"."campaign_draft_edits"."body") <= 12000)
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."campaign_enrollments" (
	"workspace_id" uuid NOT NULL,
	"campaign_id" uuid NOT NULL,
	"lead_id" uuid NOT NULL,
	"source" text NOT NULL,
	"added_seq" bigint NOT NULL,
	"added_by" uuid,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	"removed_at" timestamp with time zone,
	"removed_by" uuid,
	CONSTRAINT "campaign_enrollments_pkey" PRIMARY KEY("campaign_id","lead_id"),
	CONSTRAINT "campaign_enrollments_source_check" CHECK ("coldoutbox"."campaign_enrollments"."source" in ('list', 'manual'))
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."campaign_revisions" (
	"workspace_id" uuid NOT NULL,
	"campaign_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"name" text NOT NULL,
	"approval_mode" text NOT NULL,
	"settings" jsonb NOT NULL,
	"audience_count" integer NOT NULL,
	"change_seq" bigint NOT NULL,
	"changed" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "campaign_revisions_pkey" PRIMARY KEY("campaign_id","revision"),
	CONSTRAINT "campaign_revisions_mode_check" CHECK (approval_mode in ('individual', 'batch', 'campaign')),
	CONSTRAINT "campaign_revisions_settings_check" CHECK (jsonb_typeof("coldoutbox"."campaign_revisions"."settings") = 'object')
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."campaigns" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"approval_mode" text DEFAULT 'individual' NOT NULL,
	"settings" jsonb NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"change_seq" bigint DEFAULT 1 NOT NULL,
	"marks" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"audience_count" integer DEFAULT 0 NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"archived_at" timestamp with time zone,
	CONSTRAINT "campaigns_workspace_id_unique" UNIQUE("workspace_id","id"),
	CONSTRAINT "campaigns_name_check" CHECK (char_length("coldoutbox"."campaigns"."name") between 1 and 120),
	CONSTRAINT "campaigns_status_check" CHECK (status in ('draft', 'archived')),
	CONSTRAINT "campaigns_mode_check" CHECK (approval_mode in ('individual', 'batch', 'campaign')),
	CONSTRAINT "campaigns_settings_check" CHECK (jsonb_typeof("coldoutbox"."campaigns"."settings") = 'object' and jsonb_typeof("coldoutbox"."campaigns"."marks") = 'object' and octet_length("coldoutbox"."campaigns"."settings"::text) <= 131072),
	CONSTRAINT "campaigns_counts_check" CHECK ("coldoutbox"."campaigns"."revision" >= 1 and "coldoutbox"."campaigns"."change_seq" >= 1 and "coldoutbox"."campaigns"."audience_count" >= 0),
	CONSTRAINT "campaigns_archived_check" CHECK (("coldoutbox"."campaigns"."status" = 'archived') = ("coldoutbox"."campaigns"."archived_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."contact_permissions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"email_hash" text NOT NULL,
	"basis" text NOT NULL,
	"reference" text NOT NULL,
	"review_on" date NOT NULL,
	"recorded_by" uuid NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"withdrawn_at" timestamp with time zone,
	"withdrawn_by" uuid,
	"withdrawn_note" text,
	CONSTRAINT "contact_permissions_hash_check" CHECK (email_hash ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "contact_permissions_basis_check" CHECK (basis in ('requested', 'relationship', 'referral', 'assessed')),
	CONSTRAINT "contact_permissions_reference_check" CHECK (char_length("coldoutbox"."contact_permissions"."reference") between 3 and 300),
	CONSTRAINT "contact_permissions_withdrawn_check" CHECK (("coldoutbox"."contact_permissions"."withdrawn_at" is null) = ("coldoutbox"."contact_permissions"."withdrawn_by" is null) and ("coldoutbox"."contact_permissions"."withdrawn_at" is null) = ("coldoutbox"."contact_permissions"."withdrawn_note" is null))
);
--> statement-breakpoint
ALTER TABLE "coldoutbox"."activity_events" DROP CONSTRAINT "activity_events_subject_type_check";--> statement-breakpoint
ALTER TABLE "coldoutbox"."campaign_acknowledgments" ADD CONSTRAINT "campaign_acknowledgments_campaign_fk" FOREIGN KEY ("workspace_id","campaign_id") REFERENCES "coldoutbox"."campaigns"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."campaign_decisions" ADD CONSTRAINT "campaign_decisions_campaign_fk" FOREIGN KEY ("workspace_id","campaign_id") REFERENCES "coldoutbox"."campaigns"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."campaign_draft_edits" ADD CONSTRAINT "campaign_draft_edits_campaign_fk" FOREIGN KEY ("workspace_id","campaign_id") REFERENCES "coldoutbox"."campaigns"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."campaign_enrollments" ADD CONSTRAINT "campaign_enrollments_campaign_fk" FOREIGN KEY ("workspace_id","campaign_id") REFERENCES "coldoutbox"."campaigns"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."campaign_enrollments" ADD CONSTRAINT "campaign_enrollments_lead_fk" FOREIGN KEY ("workspace_id","lead_id") REFERENCES "coldoutbox"."leads"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."campaign_revisions" ADD CONSTRAINT "campaign_revisions_campaign_fk" FOREIGN KEY ("workspace_id","campaign_id") REFERENCES "coldoutbox"."campaigns"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."campaigns" ADD CONSTRAINT "campaigns_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."contact_permissions" ADD CONSTRAINT "contact_permissions_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "campaign_acknowledgments_once_unique" ON "coldoutbox"."campaign_acknowledgments" USING btree ("campaign_id","step",coalesce(lead_id::text, ''),"fingerprint","code");--> statement-breakpoint
CREATE INDEX "campaign_decisions_draft_idx" ON "coldoutbox"."campaign_decisions" USING btree ("campaign_id","lead_id","step","seq" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "campaign_decisions_recent_idx" ON "coldoutbox"."campaign_decisions" USING btree ("campaign_id","decided_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "campaign_draft_edits_draft_idx" ON "coldoutbox"."campaign_draft_edits" USING btree ("campaign_id","lead_id","step","seq" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "campaign_enrollments_lead_idx" ON "coldoutbox"."campaign_enrollments" USING btree ("workspace_id","lead_id");--> statement-breakpoint
CREATE INDEX "campaign_enrollments_active_idx" ON "coldoutbox"."campaign_enrollments" USING btree ("campaign_id","added_seq","lead_id");--> statement-breakpoint
CREATE INDEX "campaigns_workspace_updated_idx" ON "coldoutbox"."campaigns" USING btree ("workspace_id","updated_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "contact_permissions_active_unique" ON "coldoutbox"."contact_permissions" USING btree ("workspace_id","email_hash") WHERE withdrawn_at is null;--> statement-breakpoint
ALTER TABLE "coldoutbox"."activity_events" ADD CONSTRAINT "activity_events_subject_type_check" CHECK ("coldoutbox"."activity_events"."subject_type" in ('workspace', 'invitation', 'member', 'import', 'lead', 'leads', 'tag', 'source', 'list', 'stage', 'view', 'mailbox', 'conversation', 'hold', 'company', 'domain', 'integration', 'campaign'));