CREATE TABLE "coldoutbox"."analytics_connections" (
	"workspace_id" uuid PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"hostname" text NOT NULL,
	"key_id" text,
	"sealed" "bytea",
	"events" text[] DEFAULT '{}'::text[] NOT NULL,
	"simulated" boolean DEFAULT false NOT NULL,
	"last_status" text,
	"last_attempt_at" timestamp with time zone,
	"last_synced_at" timestamp with time zone,
	"synced_from" date,
	"synced_to" date,
	"connected_by" uuid,
	"connected_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "analytics_connections_provider_check" CHECK (provider in ('simple_analytics')),
	CONSTRAINT "analytics_connections_hostname_check" CHECK (char_length("coldoutbox"."analytics_connections"."hostname") between 3 and 253 and "coldoutbox"."analytics_connections"."hostname" ~ '^[a-z0-9.-]+$'),
	CONSTRAINT "analytics_connections_events_check" CHECK (cardinality("coldoutbox"."analytics_connections"."events") <= 10),
	CONSTRAINT "analytics_connections_key_check" CHECK (("coldoutbox"."analytics_connections"."sealed" is null) = ("coldoutbox"."analytics_connections"."key_id" is null) and coalesce(octet_length("coldoutbox"."analytics_connections"."sealed"), 0) <= 4096),
	CONSTRAINT "analytics_connections_status_check" CHECK (coalesce(char_length("coldoutbox"."analytics_connections"."last_status"), 0) <= 40)
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."analytics_daily" (
	"workspace_id" uuid NOT NULL,
	"ref" text NOT NULL,
	"day" date NOT NULL,
	"pageviews" integer NOT NULL,
	"visitors" integer NOT NULL,
	CONSTRAINT "analytics_daily_pkey" PRIMARY KEY("workspace_id","ref","day"),
	CONSTRAINT "analytics_daily_counts_check" CHECK ("coldoutbox"."analytics_daily"."pageviews" >= 0 and "coldoutbox"."analytics_daily"."visitors" >= 0),
	CONSTRAINT "analytics_daily_ref_check" CHECK (char_length("coldoutbox"."analytics_daily"."ref") <= 32)
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."analytics_events" (
	"workspace_id" uuid NOT NULL,
	"period_days" smallint NOT NULL,
	"ref" text NOT NULL,
	"event" text NOT NULL,
	"total" integer NOT NULL,
	CONSTRAINT "analytics_events_pkey" PRIMARY KEY("workspace_id","period_days","ref","event"),
	CONSTRAINT "analytics_events_period_check" CHECK ("coldoutbox"."analytics_events"."period_days" in (7, 14, 30)),
	CONSTRAINT "analytics_events_total_check" CHECK ("coldoutbox"."analytics_events"."total" >= 0),
	CONSTRAINT "analytics_events_name_check" CHECK (char_length("coldoutbox"."analytics_events"."event") between 1 and 100)
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."mailbox_attribution_codes" (
	"workspace_id" uuid NOT NULL,
	"mailbox_id" uuid NOT NULL,
	"code" text NOT NULL,
	"domain" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mailbox_attribution_codes_pkey" PRIMARY KEY("workspace_id","mailbox_id"),
	CONSTRAINT "mailbox_attribution_codes_code_unique" UNIQUE("workspace_id","code"),
	CONSTRAINT "mailbox_attribution_codes_code_check" CHECK ("coldoutbox"."mailbox_attribution_codes"."code" ~ '^[a-z0-9][a-z0-9-]{0,31}$'),
	CONSTRAINT "mailbox_attribution_codes_domain_check" CHECK (char_length("coldoutbox"."mailbox_attribution_codes"."domain") between 1 and 253)
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."website_attribution" (
	"workspace_id" uuid PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"site_host" text NOT NULL,
	"plain_text" text DEFAULT 'as_written' NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "website_attribution_host_check" CHECK (char_length("coldoutbox"."website_attribution"."site_host") between 3 and 253 and "coldoutbox"."website_attribution"."site_host" = lower("coldoutbox"."website_attribution"."site_host") and "coldoutbox"."website_attribution"."site_host" ~ '^[a-z0-9.-]+$'),
	CONSTRAINT "website_attribution_plain_check" CHECK (plain_text in ('as_written', 'full_url'))
);
--> statement-breakpoint
ALTER TABLE "coldoutbox"."analytics_connections" ADD CONSTRAINT "analytics_connections_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."analytics_daily" ADD CONSTRAINT "analytics_daily_connection_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."analytics_connections"("workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."analytics_events" ADD CONSTRAINT "analytics_events_connection_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."analytics_connections"("workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."mailbox_attribution_codes" ADD CONSTRAINT "mailbox_attribution_codes_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."website_attribution" ADD CONSTRAINT "website_attribution_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;