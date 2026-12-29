CREATE TABLE "coldoutbox"."conversation_leads" (
	"workspace_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"lead_id" uuid NOT NULL,
	CONSTRAINT "conversation_leads_pkey" PRIMARY KEY("conversation_id","lead_id")
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."mail_conversations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"mailbox_id" uuid NOT NULL,
	"provider_thread_id" text NOT NULL,
	"subject" text NOT NULL,
	"subject_key" text NOT NULL,
	"participants" text[] DEFAULT '{}'::text[] NOT NULL,
	"message_count" integer DEFAULT 0 NOT NULL,
	"unread_count" integer DEFAULT 0 NOT NULL,
	"first_message_at" timestamp with time zone,
	"last_message_at" timestamp with time zone,
	"last_inbound_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mail_conversations_workspace_id_unique" UNIQUE("workspace_id","id"),
	CONSTRAINT "mail_conversations_thread_unique" UNIQUE("mailbox_id","provider_thread_id"),
	CONSTRAINT "mail_conversations_text_check" CHECK (char_length("coldoutbox"."mail_conversations"."subject") <= 300 and char_length("coldoutbox"."mail_conversations"."provider_thread_id") <= 300)
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."mail_dismissed" (
	"workspace_id" uuid NOT NULL,
	"mailbox_id" uuid NOT NULL,
	"message_hash" text NOT NULL,
	"dismissed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mail_dismissed_pkey" PRIMARY KEY("mailbox_id","message_hash"),
	CONSTRAINT "mail_dismissed_hash_check" CHECK (message_hash ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."mail_match_reviews" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"mailbox_id" uuid NOT NULL,
	"message_id" uuid NOT NULL,
	"candidate_conversation_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_by" uuid,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "mail_match_reviews_message_unique" UNIQUE("message_id"),
	CONSTRAINT "mail_match_reviews_reason_check" CHECK ("coldoutbox"."mail_match_reviews"."reason" in ('subject_only')),
	CONSTRAINT "mail_match_reviews_status_check" CHECK (status in ('open', 'linked')),
	CONSTRAINT "mail_match_reviews_resolved_check" CHECK (("coldoutbox"."mail_match_reviews"."status" = 'open') = ("coldoutbox"."mail_match_reviews"."resolved_at" is null))
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."mail_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"mailbox_id" uuid NOT NULL,
	"conversation_id" uuid,
	"provider_message_id" text NOT NULL,
	"provider_thread_id" text NOT NULL,
	"provider_version" bigint NOT NULL,
	"internet_message_id" text,
	"in_reply_to" text,
	"reference_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"direction" text NOT NULL,
	"from_address" text,
	"from_name" text,
	"to_addresses" text[] DEFAULT '{}'::text[] NOT NULL,
	"cc_addresses" text[] DEFAULT '{}'::text[] NOT NULL,
	"subject" text NOT NULL,
	"sent_at" timestamp with time zone,
	"received_at" timestamp with time zone NOT NULL,
	"unread" boolean DEFAULT false NOT NULL,
	"folder" text NOT NULL,
	"provider_folder_id" text,
	"body_state" text NOT NULL,
	"body_key_id" text,
	"body_sealed" "bytea",
	"body_truncated" boolean DEFAULT false NOT NULL,
	"removed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mail_messages_workspace_id_unique" UNIQUE("workspace_id","id"),
	CONSTRAINT "mail_messages_provider_unique" UNIQUE("mailbox_id","provider_message_id"),
	CONSTRAINT "mail_messages_direction_check" CHECK (direction in ('inbound', 'outbound')),
	CONSTRAINT "mail_messages_folder_check" CHECK (folder in ('inbox', 'sent', 'archive', 'spam', 'trash', 'other')),
	CONSTRAINT "mail_messages_body_state_check" CHECK (body_state in ('stored', 'pending', 'not_kept')),
	CONSTRAINT "mail_messages_body_check" CHECK (("coldoutbox"."mail_messages"."body_state" = 'stored') = ("coldoutbox"."mail_messages"."body_sealed" is not null) and ("coldoutbox"."mail_messages"."body_sealed" is null) = ("coldoutbox"."mail_messages"."body_key_id" is null)),
	CONSTRAINT "mail_messages_review_check" CHECK ("coldoutbox"."mail_messages"."conversation_id" is not null or "coldoutbox"."mail_messages"."body_state" = 'not_kept'),
	CONSTRAINT "mail_messages_body_size_check" CHECK (coalesce(octet_length("coldoutbox"."mail_messages"."body_sealed"), 0) <= 262144),
	CONSTRAINT "mail_messages_text_check" CHECK (char_length("coldoutbox"."mail_messages"."subject") <= 300 and char_length("coldoutbox"."mail_messages"."provider_message_id") <= 300 and coalesce(char_length("coldoutbox"."mail_messages"."from_name"), 0) <= 120)
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."mailbox_access" (
	"workspace_id" uuid NOT NULL,
	"mailbox_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"granted_by" uuid,
	"granted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mailbox_access_pkey" PRIMARY KEY("mailbox_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."mailbox_aliases" (
	"workspace_id" uuid NOT NULL,
	"mailbox_id" uuid NOT NULL,
	"address" text NOT NULL,
	CONSTRAINT "mailbox_aliases_pkey" PRIMARY KEY("mailbox_id","address"),
	CONSTRAINT "mailbox_aliases_address_check" CHECK (char_length("coldoutbox"."mailbox_aliases"."address") between 3 and 254 and "coldoutbox"."mailbox_aliases"."address" = lower("coldoutbox"."mailbox_aliases"."address"))
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."mailbox_connect_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"state_hash" text NOT NULL,
	"binding_hash" text NOT NULL,
	"verifier_sealed" "bytea" NOT NULL,
	"redirect_uri" text NOT NULL,
	"reconnect_mailbox_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	CONSTRAINT "mailbox_connect_attempts_state_unique" UNIQUE("state_hash"),
	CONSTRAINT "mailbox_connect_attempts_provider_check" CHECK (provider in ('google', 'microsoft')),
	CONSTRAINT "mailbox_connect_attempts_state_check" CHECK (state_hash ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "mailbox_connect_attempts_binding_check" CHECK (binding_hash ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "mailbox_connect_attempts_redirect_check" CHECK (char_length("coldoutbox"."mailbox_connect_attempts"."redirect_uri") <= 500)
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."mailbox_credentials" (
	"workspace_id" uuid NOT NULL,
	"mailbox_id" uuid PRIMARY KEY NOT NULL,
	"key_id" text NOT NULL,
	"sealed" "bytea" NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mailbox_credentials_size_check" CHECK (octet_length("coldoutbox"."mailbox_credentials"."sealed") <= 65536)
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."mailbox_folders" (
	"workspace_id" uuid NOT NULL,
	"mailbox_id" uuid NOT NULL,
	"folder_id" text NOT NULL,
	"name" text NOT NULL,
	"well_known" text,
	"next_link" text,
	"delta_link" text,
	"resets" integer DEFAULT 0 NOT NULL,
	"last_synced_at" timestamp with time zone,
	"removed_at" timestamp with time zone,
	CONSTRAINT "mailbox_folders_pkey" PRIMARY KEY("mailbox_id","folder_id"),
	CONSTRAINT "mailbox_folders_text_check" CHECK (char_length("coldoutbox"."mailbox_folders"."folder_id") <= 300 and char_length("coldoutbox"."mailbox_folders"."name") <= 200),
	CONSTRAINT "mailbox_folders_link_check" CHECK (coalesce(char_length("coldoutbox"."mailbox_folders"."next_link"), 0) <= 4000 and coalesce(char_length("coldoutbox"."mailbox_folders"."delta_link"), 0) <= 4000)
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."mailbox_sync_schedule" (
	"mailbox_id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"next_sync_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."mailbox_sync_state" (
	"workspace_id" uuid NOT NULL,
	"mailbox_id" uuid PRIMARY KEY NOT NULL,
	"phase" text DEFAULT 'initial' NOT NULL,
	"coverage" text DEFAULT 'none' NOT NULL,
	"cursor" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"lease_id" uuid,
	"lease_expires_at" timestamp with time zone,
	"last_attempt_at" timestamp with time zone,
	"last_success_at" timestamp with time zone,
	"last_error" text,
	"last_error_at" timestamp with time zone,
	"consecutive_failures" integer DEFAULT 0 NOT NULL,
	"history_rebuilds" integer DEFAULT 0 NOT NULL,
	"last_rebuild_at" timestamp with time zone,
	"messages_examined" bigint DEFAULT 0 NOT NULL,
	"messages_kept" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mailbox_sync_state_phase_check" CHECK (phase in ('initial', 'incremental', 'rebuilding')),
	CONSTRAINT "mailbox_sync_state_coverage_check" CHECK (coverage in ('none', 'partial', 'complete')),
	CONSTRAINT "mailbox_sync_state_lease_check" CHECK (("coldoutbox"."mailbox_sync_state"."lease_id" is null) = ("coldoutbox"."mailbox_sync_state"."lease_expires_at" is null)),
	CONSTRAINT "mailbox_sync_state_cursor_check" CHECK (jsonb_typeof("coldoutbox"."mailbox_sync_state"."cursor") = 'object')
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."mailboxes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"provider_account_id" text NOT NULL,
	"email" text NOT NULL,
	"display_name" text,
	"domain" text NOT NULL,
	"status" text DEFAULT 'connected' NOT NULL,
	"status_reason" text,
	"granted_scopes" text[] DEFAULT '{}'::text[] NOT NULL,
	"simulated" boolean DEFAULT false NOT NULL,
	"connected_by" uuid NOT NULL,
	"connected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status_changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mailboxes_workspace_id_unique" UNIQUE("workspace_id","id"),
	CONSTRAINT "mailboxes_provider_account_unique" UNIQUE("provider","provider_account_id"),
	CONSTRAINT "mailboxes_provider_check" CHECK (provider in ('google', 'microsoft')),
	CONSTRAINT "mailboxes_status_check" CHECK (status in ('connected', 'reconnect_required', 'disconnected')),
	CONSTRAINT "mailboxes_reason_check" CHECK (("coldoutbox"."mailboxes"."status" = 'connected') = ("coldoutbox"."mailboxes"."status_reason" is null) and ("coldoutbox"."mailboxes"."status_reason" is null or status_reason in ('revoked', 'permission_missing', 'admin_policy', 'disconnected_by_user', 'credentials_unreadable'))),
	CONSTRAINT "mailboxes_email_check" CHECK (char_length("coldoutbox"."mailboxes"."email") between 3 and 254 and "coldoutbox"."mailboxes"."email" = lower("coldoutbox"."mailboxes"."email")),
	CONSTRAINT "mailboxes_account_check" CHECK (char_length("coldoutbox"."mailboxes"."provider_account_id") between 1 and 300),
	CONSTRAINT "mailboxes_display_name_check" CHECK ("coldoutbox"."mailboxes"."display_name" is null or char_length("coldoutbox"."mailboxes"."display_name") <= 120)
);
--> statement-breakpoint
ALTER TABLE "coldoutbox"."activity_events" DROP CONSTRAINT "activity_events_subject_type_check";--> statement-breakpoint
ALTER TABLE "coldoutbox"."conversation_leads" ADD CONSTRAINT "conversation_leads_conversation_fk" FOREIGN KEY ("workspace_id","conversation_id") REFERENCES "coldoutbox"."mail_conversations"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."conversation_leads" ADD CONSTRAINT "conversation_leads_lead_fk" FOREIGN KEY ("workspace_id","lead_id") REFERENCES "coldoutbox"."leads"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."mail_conversations" ADD CONSTRAINT "mail_conversations_mailbox_fk" FOREIGN KEY ("workspace_id","mailbox_id") REFERENCES "coldoutbox"."mailboxes"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."mail_dismissed" ADD CONSTRAINT "mail_dismissed_mailbox_fk" FOREIGN KEY ("workspace_id","mailbox_id") REFERENCES "coldoutbox"."mailboxes"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."mail_match_reviews" ADD CONSTRAINT "mail_match_reviews_mailbox_fk" FOREIGN KEY ("workspace_id","mailbox_id") REFERENCES "coldoutbox"."mailboxes"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."mail_match_reviews" ADD CONSTRAINT "mail_match_reviews_message_fk" FOREIGN KEY ("workspace_id","message_id") REFERENCES "coldoutbox"."mail_messages"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."mail_match_reviews" ADD CONSTRAINT "mail_match_reviews_conversation_fk" FOREIGN KEY ("workspace_id","candidate_conversation_id") REFERENCES "coldoutbox"."mail_conversations"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."mail_messages" ADD CONSTRAINT "mail_messages_mailbox_fk" FOREIGN KEY ("workspace_id","mailbox_id") REFERENCES "coldoutbox"."mailboxes"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."mail_messages" ADD CONSTRAINT "mail_messages_conversation_fk" FOREIGN KEY ("workspace_id","conversation_id") REFERENCES "coldoutbox"."mail_conversations"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."mailbox_access" ADD CONSTRAINT "mailbox_access_mailbox_fk" FOREIGN KEY ("workspace_id","mailbox_id") REFERENCES "coldoutbox"."mailboxes"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."mailbox_access" ADD CONSTRAINT "mailbox_access_member_fk" FOREIGN KEY ("workspace_id","user_id") REFERENCES "coldoutbox"."memberships"("workspace_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."mailbox_aliases" ADD CONSTRAINT "mailbox_aliases_mailbox_fk" FOREIGN KEY ("workspace_id","mailbox_id") REFERENCES "coldoutbox"."mailboxes"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."mailbox_connect_attempts" ADD CONSTRAINT "mailbox_connect_attempts_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."mailbox_connect_attempts" ADD CONSTRAINT "mailbox_connect_attempts_user_fk" FOREIGN KEY ("user_id") REFERENCES "coldoutbox"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."mailbox_credentials" ADD CONSTRAINT "mailbox_credentials_mailbox_fk" FOREIGN KEY ("workspace_id","mailbox_id") REFERENCES "coldoutbox"."mailboxes"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."mailbox_folders" ADD CONSTRAINT "mailbox_folders_mailbox_fk" FOREIGN KEY ("workspace_id","mailbox_id") REFERENCES "coldoutbox"."mailboxes"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."mailbox_sync_schedule" ADD CONSTRAINT "mailbox_sync_schedule_mailbox_fk" FOREIGN KEY ("workspace_id","mailbox_id") REFERENCES "coldoutbox"."mailboxes"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."mailbox_sync_state" ADD CONSTRAINT "mailbox_sync_state_mailbox_fk" FOREIGN KEY ("workspace_id","mailbox_id") REFERENCES "coldoutbox"."mailboxes"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."mailboxes" ADD CONSTRAINT "mailboxes_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."mailboxes" ADD CONSTRAINT "mailboxes_connected_by_fk" FOREIGN KEY ("connected_by") REFERENCES "coldoutbox"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "conversation_leads_lead_idx" ON "coldoutbox"."conversation_leads" USING btree ("workspace_id","lead_id");--> statement-breakpoint
CREATE INDEX "mail_conversations_recent_idx" ON "coldoutbox"."mail_conversations" USING btree ("workspace_id","last_message_at" DESC NULLS LAST,"id");--> statement-breakpoint
CREATE INDEX "mail_conversations_subject_idx" ON "coldoutbox"."mail_conversations" USING btree ("mailbox_id","subject_key");--> statement-breakpoint
CREATE INDEX "mail_match_reviews_open_idx" ON "coldoutbox"."mail_match_reviews" USING btree ("workspace_id","status","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "mail_messages_conversation_idx" ON "coldoutbox"."mail_messages" USING btree ("conversation_id","received_at");--> statement-breakpoint
CREATE INDEX "mail_messages_internet_id_idx" ON "coldoutbox"."mail_messages" USING btree ("mailbox_id","internet_message_id");--> statement-breakpoint
CREATE INDEX "mail_messages_pending_body_idx" ON "coldoutbox"."mail_messages" USING btree ("mailbox_id") WHERE body_state = 'pending';--> statement-breakpoint
CREATE INDEX "mailbox_access_user_idx" ON "coldoutbox"."mailbox_access" USING btree ("workspace_id","user_id");--> statement-breakpoint
CREATE INDEX "mailbox_aliases_workspace_address_idx" ON "coldoutbox"."mailbox_aliases" USING btree ("workspace_id","address");--> statement-breakpoint
CREATE INDEX "mailbox_connect_attempts_expiry_idx" ON "coldoutbox"."mailbox_connect_attempts" USING btree ("workspace_id","expires_at");--> statement-breakpoint
CREATE INDEX "mailbox_sync_schedule_due_idx" ON "coldoutbox"."mailbox_sync_schedule" USING btree ("next_sync_at");--> statement-breakpoint
CREATE INDEX "mailboxes_workspace_domain_idx" ON "coldoutbox"."mailboxes" USING btree ("workspace_id","domain","email");--> statement-breakpoint
ALTER TABLE "coldoutbox"."activity_events" ADD CONSTRAINT "activity_events_subject_type_check" CHECK ("coldoutbox"."activity_events"."subject_type" in ('workspace', 'invitation', 'member', 'import', 'lead', 'leads', 'tag', 'source', 'list', 'stage', 'view', 'mailbox', 'conversation'));