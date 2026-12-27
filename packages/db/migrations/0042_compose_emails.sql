CREATE TABLE "coldoutbox"."compose_emails" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"created_by" uuid NOT NULL,
	"mailbox_id" uuid,
	"recipient" text DEFAULT '' NOT NULL,
	"subject" text DEFAULT '' NOT NULL,
	"body" text DEFAULT '' NOT NULL,
	"signature" text DEFAULT '' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"intent_id" uuid,
	"scheduled_for" timestamp with time zone,
	"time_zone" text,
	"confirmed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "compose_emails_workspace_id_unique" UNIQUE("workspace_id","id"),
	CONSTRAINT "compose_emails_text_check" CHECK (char_length("coldoutbox"."compose_emails"."recipient") <= 320 and char_length("coldoutbox"."compose_emails"."subject") <= 300
      and char_length("coldoutbox"."compose_emails"."body") <= 10000 and char_length("coldoutbox"."compose_emails"."signature") <= 2000
      and coalesce(char_length("coldoutbox"."compose_emails"."time_zone"), 0) <= 64),
	CONSTRAINT "compose_emails_revision_check" CHECK ("coldoutbox"."compose_emails"."revision" >= 1),
	CONSTRAINT "compose_emails_confirmed_check" CHECK (("coldoutbox"."compose_emails"."intent_id" is null) = ("coldoutbox"."compose_emails"."confirmed_at" is null))
);
--> statement-breakpoint
ALTER TABLE "coldoutbox"."send_intents" DROP CONSTRAINT "send_intents_kind_check";--> statement-breakpoint
ALTER TABLE "coldoutbox"."compose_emails" ADD CONSTRAINT "compose_emails_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."compose_emails" ADD CONSTRAINT "compose_emails_intent_fk" FOREIGN KEY ("workspace_id","intent_id") REFERENCES "coldoutbox"."send_intents"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "compose_emails_intent_unique" ON "coldoutbox"."compose_emails" USING btree ("workspace_id","intent_id") WHERE intent_id is not null;--> statement-breakpoint
CREATE INDEX "compose_emails_drafts_idx" ON "coldoutbox"."compose_emails" USING btree ("workspace_id","created_by","updated_at" DESC NULLS LAST) WHERE intent_id is null;--> statement-breakpoint
CREATE INDEX "compose_emails_confirmed_idx" ON "coldoutbox"."compose_emails" USING btree ("workspace_id","confirmed_at" DESC NULLS LAST) WHERE intent_id is not null;--> statement-breakpoint
ALTER TABLE "coldoutbox"."send_intents" ADD CONSTRAINT "send_intents_kind_check" CHECK (kind in ('campaign', 'reply', 'placement_test', 'manual'));