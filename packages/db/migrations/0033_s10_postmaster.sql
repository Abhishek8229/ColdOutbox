CREATE TABLE "coldoutbox"."postmaster_connect_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"state_hash" text NOT NULL,
	"binding_hash" text NOT NULL,
	"verifier_sealed" "bytea" NOT NULL,
	"redirect_uri" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	CONSTRAINT "postmaster_connect_attempts_state_unique" UNIQUE("state_hash"),
	CONSTRAINT "postmaster_connect_attempts_state_check" CHECK (state_hash ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "postmaster_connect_attempts_binding_check" CHECK (binding_hash ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "postmaster_connect_attempts_redirect_check" CHECK (char_length("coldoutbox"."postmaster_connect_attempts"."redirect_uri") <= 500)
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."postmaster_connections" (
	"workspace_id" uuid PRIMARY KEY NOT NULL,
	"account_email" text NOT NULL,
	"account_subject_hash" text NOT NULL,
	"granted_scopes" text[] DEFAULT '{}'::text[] NOT NULL,
	"key_id" text,
	"sealed" "bytea",
	"status" text DEFAULT 'connected' NOT NULL,
	"status_reason" text,
	"simulated" boolean DEFAULT false NOT NULL,
	"connected_by" uuid NOT NULL,
	"connected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status_changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_attempt_at" timestamp with time zone,
	"last_success_at" timestamp with time zone,
	"last_error" text,
	"last_error_at" timestamp with time zone,
	"refresh_requested_at" timestamp with time zone,
	"retry_after" timestamp with time zone,
	CONSTRAINT "postmaster_connections_status_check" CHECK (status in ('connected', 'needs_reconnect')),
	CONSTRAINT "postmaster_connections_reason_check" CHECK (("coldoutbox"."postmaster_connections"."status" = 'connected') = ("coldoutbox"."postmaster_connections"."status_reason" is null) and ("coldoutbox"."postmaster_connections"."status_reason" is null or status_reason in ('revoked', 'permission_missing', 'key_unreadable', 'connector_removed', 'api_disabled'))),
	CONSTRAINT "postmaster_connections_secret_check" CHECK (("coldoutbox"."postmaster_connections"."sealed" is null) = ("coldoutbox"."postmaster_connections"."key_id" is null) and ("coldoutbox"."postmaster_connections"."status" <> 'connected' or "coldoutbox"."postmaster_connections"."sealed" is not null) and coalesce(octet_length("coldoutbox"."postmaster_connections"."sealed"), 0) <= 4096),
	CONSTRAINT "postmaster_connections_subject_check" CHECK (account_subject_hash ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "postmaster_connections_text_check" CHECK (char_length("coldoutbox"."postmaster_connections"."account_email") between 3 and 320 and cardinality("coldoutbox"."postmaster_connections"."granted_scopes") <= 10 and coalesce(char_length("coldoutbox"."postmaster_connections"."last_error"), 0) <= 40)
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."postmaster_daily_stats" (
	"workspace_id" uuid NOT NULL,
	"domain" text NOT NULL,
	"report_on" date NOT NULL,
	"metric" text NOT NULL,
	"value" double precision NOT NULL,
	"fetched_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "postmaster_daily_stats_pkey" PRIMARY KEY("workspace_id","domain","report_on","metric"),
	CONSTRAINT "postmaster_daily_stats_metric_check" CHECK ("coldoutbox"."postmaster_daily_stats"."metric" ~ '^[a-z][a-z_]{2,60}$'),
	CONSTRAINT "postmaster_daily_stats_value_check" CHECK ("coldoutbox"."postmaster_daily_stats"."value" >= 0 and ("coldoutbox"."postmaster_daily_stats"."metric" like '%count%' or "coldoutbox"."postmaster_daily_stats"."value" <= 1))
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."postmaster_domains" (
	"workspace_id" uuid NOT NULL,
	"domain" text NOT NULL,
	"state" text DEFAULT 'not_synced' NOT NULL,
	"last_attempt_at" timestamp with time zone,
	"last_success_at" timestamp with time zone,
	"latest_report_on" date,
	"rejected_values" integer DEFAULT 0 NOT NULL,
	"simulated" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "postmaster_domains_pkey" PRIMARY KEY("workspace_id","domain"),
	CONSTRAINT "postmaster_domains_domain_check" CHECK (char_length("coldoutbox"."postmaster_domains"."domain") between 3 and 253 and "coldoutbox"."postmaster_domains"."domain" = lower("coldoutbox"."postmaster_domains"."domain")),
	CONSTRAINT "postmaster_domains_state_check" CHECK (state in ('not_synced', 'ok', 'partial', 'no_data', 'access_denied', 'rate_limited', 'unavailable', 'unexpected')),
	CONSTRAINT "postmaster_domains_rejected_check" CHECK ("coldoutbox"."postmaster_domains"."rejected_values" >= 0)
);
--> statement-breakpoint
ALTER TABLE "coldoutbox"."postmaster_connect_attempts" ADD CONSTRAINT "postmaster_connect_attempts_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."postmaster_connect_attempts" ADD CONSTRAINT "postmaster_connect_attempts_user_fk" FOREIGN KEY ("user_id") REFERENCES "coldoutbox"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."postmaster_connections" ADD CONSTRAINT "postmaster_connections_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."postmaster_connections" ADD CONSTRAINT "postmaster_connections_user_fk" FOREIGN KEY ("connected_by") REFERENCES "coldoutbox"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."postmaster_daily_stats" ADD CONSTRAINT "postmaster_daily_stats_domain_fk" FOREIGN KEY ("workspace_id","domain") REFERENCES "coldoutbox"."postmaster_domains"("workspace_id","domain") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."postmaster_domains" ADD CONSTRAINT "postmaster_domains_connection_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."postmaster_connections"("workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "postmaster_connect_attempts_expiry_idx" ON "coldoutbox"."postmaster_connect_attempts" USING btree ("workspace_id","expires_at");