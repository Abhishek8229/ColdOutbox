CREATE TABLE "coldoutbox"."domain_checks" (
	"workspace_id" uuid NOT NULL,
	"domain" text NOT NULL,
	"domain_state" text NOT NULL,
	"mail_route" text NOT NULL,
	"mx_hosts" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"failure" text,
	"method" text NOT NULL,
	"attempts" integer DEFAULT 1 NOT NULL,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "domain_checks_pkey" PRIMARY KEY("workspace_id","domain"),
	CONSTRAINT "domain_checks_state_check" CHECK (domain_state in ('exists', 'not_found', 'unknown', 'reserved')),
	CONSTRAINT "domain_checks_route_check" CHECK (mail_route in ('mx', 'implicit', 'null_mx', 'none', 'unknown')),
	CONSTRAINT "domain_checks_method_check" CHECK ("coldoutbox"."domain_checks"."method" in ('dns', 'fixture', 'none')),
	CONSTRAINT "domain_checks_domain_check" CHECK (char_length("coldoutbox"."domain_checks"."domain") between 3 and 253)
);
--> statement-breakpoint
ALTER TABLE "coldoutbox"."domain_checks" ADD CONSTRAINT "domain_checks_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "domain_checks_expiry_idx" ON "coldoutbox"."domain_checks" USING btree ("workspace_id","expires_at");