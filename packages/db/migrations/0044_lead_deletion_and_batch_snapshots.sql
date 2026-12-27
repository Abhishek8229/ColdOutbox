-- Lead deletion (Recycle Bin, separate from Archive) and frozen External AI batch snapshots.
--
-- Backward compatible: every new column is nullable or has a default, so existing leads stay active or
-- archived exactly as before and existing batches keep a null snapshot (rebuilt with the original fields).
-- Recovery: the columns, index and constraints can be dropped without touching any other data.
ALTER TABLE "coldoutbox"."campaign_external_batches" DROP CONSTRAINT "campaign_external_batches_shape_check";--> statement-breakpoint
ALTER TABLE "coldoutbox"."campaign_external_batches" ADD COLUMN "snapshot" jsonb;--> statement-breakpoint
ALTER TABLE "coldoutbox"."leads" ADD COLUMN "deleted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "coldoutbox"."leads" ADD COLUMN "deleted_by" uuid;--> statement-breakpoint
ALTER TABLE "coldoutbox"."leads" ADD COLUMN "archived_before_delete" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "leads_workspace_deleted_idx" ON "coldoutbox"."leads" USING btree ("workspace_id","deleted_at" DESC NULLS LAST) WHERE deleted_at is not null;--> statement-breakpoint
ALTER TABLE "coldoutbox"."campaign_external_batches" ADD CONSTRAINT "campaign_external_batches_shape_check" CHECK ("coldoutbox"."campaign_external_batches"."number" >= 1 and "coldoutbox"."campaign_external_batches"."code" ~ '^[2-9A-HJKMNP-Z]{4}$'
      and cardinality("coldoutbox"."campaign_external_batches"."lead_ids") between 1 and 50 and cardinality("coldoutbox"."campaign_external_batches"."steps") between 1 and 3
      and "coldoutbox"."campaign_external_batches"."steps" <@ array['initial', 'follow_up_1', 'follow_up_2']::text[]
      and char_length("coldoutbox"."campaign_external_batches"."settings_digest") = 64
      and ("coldoutbox"."campaign_external_batches"."last_import" is null or octet_length("coldoutbox"."campaign_external_batches"."last_import"::text) <= 65536)
      and ("coldoutbox"."campaign_external_batches"."snapshot" is null or (jsonb_typeof("coldoutbox"."campaign_external_batches"."snapshot") = 'object'
        and octet_length("coldoutbox"."campaign_external_batches"."snapshot"::text) <= 4194304)));--> statement-breakpoint
ALTER TABLE "coldoutbox"."leads" ADD CONSTRAINT "leads_deleted_check" CHECK ("coldoutbox"."leads"."deleted_at" is null or "coldoutbox"."leads"."archived_at" is not null);