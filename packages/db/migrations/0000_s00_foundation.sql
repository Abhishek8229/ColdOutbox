CREATE SCHEMA "coldoutbox";
--> statement-breakpoint
CREATE TABLE "coldoutbox"."diagnostic_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"request_key" text NOT NULL,
	"outcome" text NOT NULL,
	"hold_ms" integer DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"effect_count" integer DEFAULT 0 NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "diagnostic_runs_request_key_unique" UNIQUE("request_key"),
	CONSTRAINT "diagnostic_runs_outcome_check" CHECK ("coldoutbox"."diagnostic_runs"."outcome" in ('succeed', 'fail')),
	CONSTRAINT "diagnostic_runs_status_check" CHECK ("coldoutbox"."diagnostic_runs"."status" in ('queued', 'completed')),
	CONSTRAINT "diagnostic_runs_hold_ms_check" CHECK ("coldoutbox"."diagnostic_runs"."hold_ms" between 0 and 30000),
	CONSTRAINT "diagnostic_runs_request_key_check" CHECK (char_length("coldoutbox"."diagnostic_runs"."request_key") between 8 and 128),
	CONSTRAINT "diagnostic_runs_completion_check" CHECK (("coldoutbox"."diagnostic_runs"."status" = 'completed') = ("coldoutbox"."diagnostic_runs"."completed_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."service_heartbeats" (
	"instance_id" uuid PRIMARY KEY NOT NULL,
	"service" text NOT NULL,
	"version" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	"stopped_at" timestamp with time zone,
	CONSTRAINT "service_heartbeats_service_check" CHECK ("coldoutbox"."service_heartbeats"."service" in ('worker'))
);
--> statement-breakpoint
CREATE INDEX "diagnostic_runs_requested_at_idx" ON "coldoutbox"."diagnostic_runs" USING btree ("requested_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "service_heartbeats_service_last_seen_idx" ON "coldoutbox"."service_heartbeats" USING btree ("service","last_seen_at" DESC NULLS LAST);