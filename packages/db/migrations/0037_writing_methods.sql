CREATE TABLE "coldoutbox"."campaign_external_batches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"campaign_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"code" text NOT NULL,
	"steps" text[] NOT NULL,
	"lead_ids" uuid[] NOT NULL,
	"settings_digest" text NOT NULL,
	"last_import" jsonb,
	"imported_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "campaign_external_batches_workspace_id_unique" UNIQUE("workspace_id","id"),
	CONSTRAINT "campaign_external_batches_shape_check" CHECK ("coldoutbox"."campaign_external_batches"."number" >= 1 and "coldoutbox"."campaign_external_batches"."code" ~ '^[2-9A-HJKMNP-Z]{4}$'
      and cardinality("coldoutbox"."campaign_external_batches"."lead_ids") between 1 and 50 and cardinality("coldoutbox"."campaign_external_batches"."steps") between 1 and 3
      and "coldoutbox"."campaign_external_batches"."steps" <@ array['initial', 'follow_up_1', 'follow_up_2']::text[]
      and char_length("coldoutbox"."campaign_external_batches"."settings_digest") = 64
      and ("coldoutbox"."campaign_external_batches"."last_import" is null or octet_length("coldoutbox"."campaign_external_batches"."last_import"::text) <= 65536))
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."email_structures" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"category" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"subject" text DEFAULT '' NOT NULL,
	"body" text DEFAULT '' NOT NULL,
	"signature" text DEFAULT '' NOT NULL,
	"follow_ups" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"removed_at" timestamp with time zone,
	"removed_by" uuid,
	CONSTRAINT "email_structures_workspace_id_unique" UNIQUE("workspace_id","id"),
	CONSTRAINT "email_structures_category_check" CHECK (category in ('job', 'product_sales', 'service_sales', 'freelancing', 'networking', 'partnerships', 'general')),
	CONSTRAINT "email_structures_text_check" CHECK (char_length("coldoutbox"."email_structures"."name") between 1 and 80 and char_length("coldoutbox"."email_structures"."description") <= 200
      and char_length("coldoutbox"."email_structures"."subject") <= 200 and char_length("coldoutbox"."email_structures"."body") <= 4000
      and char_length("coldoutbox"."email_structures"."signature") <= 1000 and jsonb_typeof("coldoutbox"."email_structures"."follow_ups") = 'array'
      and octet_length("coldoutbox"."email_structures"."follow_ups"::text) <= 12000),
	CONSTRAINT "email_structures_removed_check" CHECK (("coldoutbox"."email_structures"."removed_at" is null) = ("coldoutbox"."email_structures"."removed_by" is null))
);
--> statement-breakpoint
ALTER TABLE "coldoutbox"."campaign_draft_edits" DROP CONSTRAINT "campaign_draft_edits_origin_check";--> statement-breakpoint
ALTER TABLE "coldoutbox"."campaign_external_batches" ADD CONSTRAINT "campaign_external_batches_campaign_fk" FOREIGN KEY ("workspace_id","campaign_id") REFERENCES "coldoutbox"."campaigns"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."email_structures" ADD CONSTRAINT "email_structures_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "campaign_external_batches_number_unique" ON "coldoutbox"."campaign_external_batches" USING btree ("campaign_id","number");--> statement-breakpoint
CREATE UNIQUE INDEX "campaign_external_batches_code_unique" ON "coldoutbox"."campaign_external_batches" USING btree ("campaign_id","code");--> statement-breakpoint
CREATE INDEX "email_structures_workspace_idx" ON "coldoutbox"."email_structures" USING btree ("workspace_id","updated_at" DESC NULLS LAST);--> statement-breakpoint
ALTER TABLE "coldoutbox"."campaign_draft_edits" ADD CONSTRAINT "campaign_draft_edits_origin_check" CHECK (origin in ('manual', 'pasted', 'ai', 'template', 'external_ai'));