CREATE TABLE "coldoutbox"."mailbox_ramps" (
	"workspace_id" uuid NOT NULL,
	"mailbox_key" text NOT NULL,
	"start_daily" integer NOT NULL,
	"target_daily" integer NOT NULL,
	"duration_days" integer NOT NULL,
	"start_date" date NOT NULL,
	"send_days" smallint[] NOT NULL,
	"window_start" integer NOT NULL,
	"window_end" integer NOT NULL,
	"time_zone" text NOT NULL,
	"state" text NOT NULL,
	"progress_days" integer DEFAULT 0 NOT NULL,
	"running_since" timestamp with time zone,
	"updated_by" uuid NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mailbox_ramps_pkey" PRIMARY KEY("workspace_id","mailbox_key"),
	CONSTRAINT "mailbox_ramps_values_check" CHECK ("coldoutbox"."mailbox_ramps"."start_daily" between 1 and 200 and "coldoutbox"."mailbox_ramps"."target_daily" between "coldoutbox"."mailbox_ramps"."start_daily" and 200
        and "coldoutbox"."mailbox_ramps"."duration_days" between 1 and 3650 and "coldoutbox"."mailbox_ramps"."progress_days" between 0 and "coldoutbox"."mailbox_ramps"."duration_days" - 1
        and cardinality("coldoutbox"."mailbox_ramps"."send_days") between 1 and 7 and "coldoutbox"."mailbox_ramps"."window_start" >= 0
        and "coldoutbox"."mailbox_ramps"."window_end" <= 1440 and "coldoutbox"."mailbox_ramps"."window_start" < "coldoutbox"."mailbox_ramps"."window_end"),
	CONSTRAINT "mailbox_ramps_state_check" CHECK ("coldoutbox"."mailbox_ramps"."state" in ('active', 'paused') and ("coldoutbox"."mailbox_ramps"."state" = 'active') = ("coldoutbox"."mailbox_ramps"."running_since" is not null)),
	CONSTRAINT "mailbox_ramps_key_check" CHECK (char_length("coldoutbox"."mailbox_ramps"."mailbox_key") between 1 and 254 and "coldoutbox"."mailbox_ramps"."mailbox_key" = lower("coldoutbox"."mailbox_ramps"."mailbox_key"))
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."warmup_schedules" (
	"workspace_id" uuid PRIMARY KEY NOT NULL,
	"state" text DEFAULT 'off' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"mailbox_ids" uuid[] NOT NULL,
	"tests_per_mailbox" integer NOT NULL,
	"recipient_gap_days" integer NOT NULL,
	"send_days" smallint[] NOT NULL,
	"window_start" integer NOT NULL,
	"window_end" integer NOT NULL,
	"time_zone" text NOT NULL,
	"subject" text NOT NULL,
	"body" text NOT NULL,
	"activated_by" uuid,
	"activated_at" timestamp with time zone,
	"updated_by" uuid NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "warmup_schedules_state_check" CHECK ("coldoutbox"."warmup_schedules"."state" in ('off', 'active', 'paused') and ("coldoutbox"."warmup_schedules"."state" = 'off' or "coldoutbox"."warmup_schedules"."activated_by" is not null)),
	CONSTRAINT "warmup_schedules_values_check" CHECK ("coldoutbox"."warmup_schedules"."tests_per_mailbox" between 1 and 200 and "coldoutbox"."warmup_schedules"."recipient_gap_days" between 1 and 3650
        and cardinality("coldoutbox"."warmup_schedules"."send_days") between 1 and 7 and "coldoutbox"."warmup_schedules"."window_start" >= 0
        and "coldoutbox"."warmup_schedules"."window_end" <= 1440 and "coldoutbox"."warmup_schedules"."window_start" < "coldoutbox"."warmup_schedules"."window_end"
        and char_length("coldoutbox"."warmup_schedules"."subject") between 1 and 200 and char_length("coldoutbox"."warmup_schedules"."body") between 1 and 5000)
);
--> statement-breakpoint
ALTER TABLE "coldoutbox"."placement_tests" DROP CONSTRAINT "placement_tests_observed_check";--> statement-breakpoint
ALTER TABLE "coldoutbox"."mail_conversations" ADD COLUMN "warmup" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "coldoutbox"."placement_test_addresses" ADD COLUMN "label" text;--> statement-breakpoint
ALTER TABLE "coldoutbox"."placement_test_addresses" ADD COLUMN "consent_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "coldoutbox"."placement_test_addresses" ADD COLUMN "consent_by" uuid;--> statement-breakpoint
ALTER TABLE "coldoutbox"."placement_test_addresses" ADD COLUMN "disabled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "coldoutbox"."placement_tests" ADD COLUMN "schedule_revision" integer;--> statement-breakpoint
ALTER TABLE "coldoutbox"."mailbox_ramps" ADD CONSTRAINT "mailbox_ramps_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."warmup_schedules" ADD CONSTRAINT "warmup_schedules_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."placement_test_addresses" ADD CONSTRAINT "placement_test_addresses_label_check" CHECK (coalesce(char_length("coldoutbox"."placement_test_addresses"."label"), 0) <= 100);--> statement-breakpoint
ALTER TABLE "coldoutbox"."placement_tests" ADD CONSTRAINT "placement_tests_observed_check" CHECK (("coldoutbox"."placement_tests"."observed_at" is null) = ("coldoutbox"."placement_tests"."observed_folder" is null)
      and ("coldoutbox"."placement_tests"."observed_folder" is null or "coldoutbox"."placement_tests"."observed_folder" in ('inbox', 'promotions', 'primary', 'other_tab', 'spam', 'not_found'))
      and coalesce("coldoutbox"."placement_tests"."spf", 'not_checked') in ('pass', 'fail', 'none', 'not_checked')
      and coalesce("coldoutbox"."placement_tests"."dkim", 'not_checked') in ('pass', 'fail', 'none', 'not_checked')
      and coalesce("coldoutbox"."placement_tests"."dmarc", 'not_checked') in ('pass', 'fail', 'none', 'not_checked')
      and coalesce(char_length("coldoutbox"."placement_tests"."note"), 0) <= 300 and coalesce(char_length("coldoutbox"."placement_tests"."test_provider"), 0) <= 40);