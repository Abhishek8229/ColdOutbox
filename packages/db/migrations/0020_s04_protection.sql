CREATE TABLE "coldoutbox"."protection_holds" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"scope" text NOT NULL,
	"target_key" text NOT NULL,
	"reason" text NOT NULL,
	"source" text NOT NULL,
	"detail" text,
	"note" text,
	"until_on" date,
	"event_id" uuid,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"released_at" timestamp with time zone,
	"released_by" uuid,
	"release_note" text,
	CONSTRAINT "protection_holds_workspace_id_unique" UNIQUE("workspace_id","id"),
	CONSTRAINT "protection_holds_scope_check" CHECK (scope in ('lead', 'company', 'mailbox', 'domain')),
	CONSTRAINT "protection_holds_reason_check" CHECK (reason in ('delivery_delayed', 'delivery_unclear', 'out_of_office', 'opt_out_review', 'provider_restriction', 'sender_authentication', 'sender_policy', 'blocklist_listing', 'manual')),
	CONSTRAINT "protection_holds_source_check" CHECK (source in ('mail', 'blocklist', 'person')),
	CONSTRAINT "protection_holds_target_check" CHECK (char_length("coldoutbox"."protection_holds"."target_key") between 1 and 260 and ("coldoutbox"."protection_holds"."scope" <> 'lead' or "coldoutbox"."protection_holds"."target_key" ~ '^[0-9a-f]{64}$')),
	CONSTRAINT "protection_holds_released_check" CHECK (("coldoutbox"."protection_holds"."released_at" is null) = ("coldoutbox"."protection_holds"."released_by" is null) and ("coldoutbox"."protection_holds"."released_at" is null) = ("coldoutbox"."protection_holds"."release_note" is null)),
	CONSTRAINT "protection_holds_text_check" CHECK (coalesce(char_length("coldoutbox"."protection_holds"."note"), 0) <= 300 and coalesce(char_length("coldoutbox"."protection_holds"."release_note"), 0) <= 300 and coalesce(char_length("coldoutbox"."protection_holds"."detail"), 0) <= 60)
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."recipient_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"mailbox_id" uuid NOT NULL,
	"mailbox_email" text NOT NULL,
	"message_hash" text NOT NULL,
	"recipient_hash" text,
	"recipient_domain" text,
	"kind" text NOT NULL,
	"category" text,
	"scope" text,
	"reason_code" text,
	"status_code" text,
	"return_on" date,
	"occurred_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "recipient_events_workspace_id_unique" UNIQUE("workspace_id","id"),
	CONSTRAINT "recipient_events_kind_check" CHECK (kind in ('delivery_failure', 'out_of_office', 'auto_reply', 'stop_request')),
	CONSTRAINT "recipient_events_hash_check" CHECK (message_hash ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "recipient_events_recipient_check" CHECK ("coldoutbox"."recipient_events"."recipient_hash" is null or "coldoutbox"."recipient_events"."recipient_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "recipient_events_failure_check" CHECK (("coldoutbox"."recipient_events"."kind" = 'delivery_failure') = ("coldoutbox"."recipient_events"."category" is not null)
      and ("coldoutbox"."recipient_events"."category" is null or category in ('permanent', 'temporary', 'sender_restriction', 'unclear'))
      and ("coldoutbox"."recipient_events"."scope" is null or scope in ('recipient', 'recipient_domain', 'sender', 'sender_domain', 'unknown'))),
	CONSTRAINT "recipient_events_text_check" CHECK (coalesce(char_length("coldoutbox"."recipient_events"."reason_code"), 0) <= 40 and coalesce(char_length("coldoutbox"."recipient_events"."recipient_domain"), 0) <= 253
      and ("coldoutbox"."recipient_events"."status_code" is null or "coldoutbox"."recipient_events"."status_code" ~ '^[245][.][0-9]{1,3}[.][0-9]{1,3}$')
      and char_length("coldoutbox"."recipient_events"."mailbox_email") <= 254)
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."sender_domains" (
	"workspace_id" uuid NOT NULL,
	"domain" text NOT NULL,
	"dkim_selectors" text[] DEFAULT '{}'::text[] NOT NULL,
	"health" jsonb,
	"health_method" text,
	"health_checked_at" timestamp with time zone,
	"health_requested_at" timestamp with time zone,
	"blocklist_state" text,
	"blocklist_listed" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"blocklist_checked_at" timestamp with time zone,
	"blocklist_fetched_at" timestamp with time zone,
	"blocklist_simulated" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sender_domains_pkey" PRIMARY KEY("workspace_id","domain"),
	CONSTRAINT "sender_domains_domain_check" CHECK (char_length("coldoutbox"."sender_domains"."domain") between 3 and 253 and "coldoutbox"."sender_domains"."domain" = lower("coldoutbox"."sender_domains"."domain")),
	CONSTRAINT "sender_domains_method_check" CHECK ("coldoutbox"."sender_domains"."health_method" is null or "coldoutbox"."sender_domains"."health_method" in ('dns', 'fixture', 'none')),
	CONSTRAINT "sender_domains_selectors_check" CHECK (cardinality("coldoutbox"."sender_domains"."dkim_selectors") <= 10),
	CONSTRAINT "sender_domains_health_check" CHECK ("coldoutbox"."sender_domains"."health" is null or jsonb_typeof("coldoutbox"."sender_domains"."health") = 'array')
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."workspace_integrations" (
	"workspace_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"key_id" text NOT NULL,
	"sealed" "bytea" NOT NULL,
	"configured_by" uuid,
	"configured_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_status" text,
	"last_checked_at" timestamp with time zone,
	CONSTRAINT "workspace_integrations_pkey" PRIMARY KEY("workspace_id","provider"),
	CONSTRAINT "workspace_integrations_provider_check" CHECK (provider in ('hetrixtools')),
	CONSTRAINT "workspace_integrations_size_check" CHECK (octet_length("coldoutbox"."workspace_integrations"."sealed") <= 4096)
);
--> statement-breakpoint
ALTER TABLE "coldoutbox"."activity_events" DROP CONSTRAINT "activity_events_subject_type_check";--> statement-breakpoint
ALTER TABLE "coldoutbox"."suppressions" DROP CONSTRAINT "suppressions_reason_check";--> statement-breakpoint
ALTER TABLE "coldoutbox"."suppressions" DROP CONSTRAINT "suppressions_withdrawn_check";--> statement-breakpoint
ALTER TABLE "coldoutbox"."mail_messages" ADD COLUMN "auto_kind" text;--> statement-breakpoint
ALTER TABLE "coldoutbox"."suppressions" ADD COLUMN "event_id" uuid;--> statement-breakpoint
ALTER TABLE "coldoutbox"."protection_holds" ADD CONSTRAINT "protection_holds_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."recipient_events" ADD CONSTRAINT "recipient_events_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."sender_domains" ADD CONSTRAINT "sender_domains_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."workspace_integrations" ADD CONSTRAINT "workspace_integrations_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "protection_holds_active_unique" ON "coldoutbox"."protection_holds" USING btree ("workspace_id","scope","target_key","reason") WHERE released_at is null;--> statement-breakpoint
CREATE INDEX "protection_holds_target_idx" ON "coldoutbox"."protection_holds" USING btree ("workspace_id","scope","target_key");--> statement-breakpoint
CREATE UNIQUE INDEX "recipient_events_once_unique" ON "coldoutbox"."recipient_events" USING btree ("workspace_id","message_hash",coalesce(recipient_hash, ''));--> statement-breakpoint
CREATE INDEX "recipient_events_recipient_idx" ON "coldoutbox"."recipient_events" USING btree ("workspace_id","recipient_hash","occurred_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "recipient_events_recent_idx" ON "coldoutbox"."recipient_events" USING btree ("workspace_id","occurred_at" DESC NULLS LAST);--> statement-breakpoint
ALTER TABLE "coldoutbox"."activity_events" ADD CONSTRAINT "activity_events_subject_type_check" CHECK ("coldoutbox"."activity_events"."subject_type" in ('workspace', 'invitation', 'member', 'import', 'lead', 'leads', 'tag', 'source', 'list', 'stage', 'view', 'mailbox', 'conversation', 'hold', 'company', 'domain', 'integration'));--> statement-breakpoint
ALTER TABLE "coldoutbox"."mail_messages" ADD CONSTRAINT "mail_messages_auto_kind_check" CHECK ("coldoutbox"."mail_messages"."auto_kind" is null or auto_kind in ('delivery_report', 'out_of_office', 'auto_reply'));--> statement-breakpoint
ALTER TABLE "coldoutbox"."suppressions" ADD CONSTRAINT "suppressions_reason_check" CHECK (reason in ('manual', 'imported_refusal', 'recipient_request', 'delivery_failure'));--> statement-breakpoint
ALTER TABLE "coldoutbox"."suppressions" ADD CONSTRAINT "suppressions_withdrawn_check" CHECK (("coldoutbox"."suppressions"."withdrawn_at" is null) = ("coldoutbox"."suppressions"."withdrawn_by" is null) and ("coldoutbox"."suppressions"."withdrawn_at" is null or "coldoutbox"."suppressions"."reason" in ('manual', 'delivery_failure')));