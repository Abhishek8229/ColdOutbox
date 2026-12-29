CREATE TABLE "coldoutbox"."activity_events" (
	"seq" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "coldoutbox"."activity_events_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"actor_user_id" uuid,
	"actor_name" text NOT NULL,
	"action" text NOT NULL,
	"reason" text NOT NULL,
	"subject_type" text NOT NULL,
	"subject_id" uuid NOT NULL,
	"subject_label" text NOT NULL,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"correlation_id" text NOT NULL,
	CONSTRAINT "activity_events_id_unique" UNIQUE("id"),
	CONSTRAINT "activity_events_subject_type_check" CHECK ("coldoutbox"."activity_events"."subject_type" in ('workspace', 'invitation', 'member')),
	CONSTRAINT "activity_events_text_check" CHECK (char_length("coldoutbox"."activity_events"."reason") <= 300 and char_length("coldoutbox"."activity_events"."subject_label") <= 200 and char_length("coldoutbox"."activity_events"."actor_name") <= 100),
	CONSTRAINT "activity_events_correlation_check" CHECK (char_length("coldoutbox"."activity_events"."correlation_id") between 1 and 64)
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."invitations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"email" text NOT NULL,
	"role" text NOT NULL,
	"token_hash" text NOT NULL,
	"workspace_name" text NOT NULL,
	"inviter_name" text NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_by" uuid,
	"accepted_at" timestamp with time zone,
	"accepted_by" uuid,
	"declined_at" timestamp with time zone,
	CONSTRAINT "invitations_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "invitations_workspace_id_unique" UNIQUE("workspace_id","id"),
	CONSTRAINT "invitations_role_check" CHECK ("coldoutbox"."invitations"."role" in ('operator', 'reviewer', 'viewer')),
	CONSTRAINT "invitations_token_hash_check" CHECK (token_hash ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "invitations_email_check" CHECK (char_length("coldoutbox"."invitations"."email") between 3 and 254 and "coldoutbox"."invitations"."email" = lower("coldoutbox"."invitations"."email")),
	CONSTRAINT "invitations_single_outcome_check" CHECK (num_nonnulls("coldoutbox"."invitations"."revoked_at", "coldoutbox"."invitations"."accepted_at", "coldoutbox"."invitations"."declined_at") <= 1),
	CONSTRAINT "invitations_accepted_check" CHECK (("coldoutbox"."invitations"."accepted_at" is null) = ("coldoutbox"."invitations"."accepted_by" is null))
);
--> statement-breakpoint
ALTER TABLE "coldoutbox"."activity_events" ADD CONSTRAINT "activity_events_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."invitations" ADD CONSTRAINT "invitations_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."invitations" ADD CONSTRAINT "invitations_created_by_fk" FOREIGN KEY ("created_by") REFERENCES "coldoutbox"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."invitations" ADD CONSTRAINT "invitations_accepted_by_fk" FOREIGN KEY ("accepted_by") REFERENCES "coldoutbox"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "activity_events_workspace_seq_idx" ON "coldoutbox"."activity_events" USING btree ("workspace_id","seq" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "invitations_workspace_created_idx" ON "coldoutbox"."invitations" USING btree ("workspace_id","created_at" DESC NULLS LAST);