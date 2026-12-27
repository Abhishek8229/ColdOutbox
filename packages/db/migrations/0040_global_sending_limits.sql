CREATE TABLE "coldoutbox"."sending_limits" (
	"workspace_id" uuid NOT NULL,
	"scope" text NOT NULL,
	"key" text NOT NULL,
	"daily_limit" integer NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sending_limits_pkey" PRIMARY KEY("workspace_id","scope","key"),
	CONSTRAINT "sending_limits_scope_check" CHECK ("coldoutbox"."sending_limits"."scope" in ('domain', 'mailbox')),
	CONSTRAINT "sending_limits_limit_check" CHECK ("coldoutbox"."sending_limits"."daily_limit" >= 0 and "coldoutbox"."sending_limits"."daily_limit" <= (case when "coldoutbox"."sending_limits"."scope" = 'mailbox' then 200 else 600 end)),
	CONSTRAINT "sending_limits_key_check" CHECK (char_length("coldoutbox"."sending_limits"."key") between 1 and 254 and "coldoutbox"."sending_limits"."key" = lower("coldoutbox"."sending_limits"."key"))
);
--> statement-breakpoint
ALTER TABLE "coldoutbox"."workspace_sending" DROP CONSTRAINT "workspace_sending_limit_check";--> statement-breakpoint
ALTER TABLE "coldoutbox"."workspace_sending" ADD COLUMN "limits_version" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "coldoutbox"."workspace_sending" ADD COLUMN "reporting_time_zone" text;--> statement-breakpoint
ALTER TABLE "coldoutbox"."sending_limits" ADD CONSTRAINT "sending_limits_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "send_intents_sent_time_idx" ON "coldoutbox"."send_intents" USING btree ("workspace_id",coalesce(accepted_at, sent_at)) WHERE status in ('accepted', 'sent');--> statement-breakpoint
CREATE INDEX "send_intents_planned_idx" ON "coldoutbox"."send_intents" USING btree ("workspace_id","due_at") WHERE status = 'scheduled';--> statement-breakpoint
ALTER TABLE "coldoutbox"."workspace_sending" ADD CONSTRAINT "workspace_sending_limits_version_check" CHECK ("coldoutbox"."workspace_sending"."limits_version" >= 0);--> statement-breakpoint
ALTER TABLE "coldoutbox"."workspace_sending" ADD CONSTRAINT "workspace_sending_reporting_zone_check" CHECK ("coldoutbox"."workspace_sending"."reporting_time_zone" is null or char_length("coldoutbox"."workspace_sending"."reporting_time_zone") between 1 and 64);--> statement-breakpoint
ALTER TABLE "coldoutbox"."workspace_sending" ADD CONSTRAINT "workspace_sending_limit_check" CHECK ("coldoutbox"."workspace_sending"."daily_limit" between 0 and 2000);