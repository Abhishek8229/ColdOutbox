ALTER TABLE "coldoutbox"."campaigns" ADD COLUMN "deleted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "coldoutbox"."campaigns" ADD COLUMN "deleted_by" uuid;--> statement-breakpoint
ALTER TABLE "coldoutbox"."campaigns" ADD CONSTRAINT "campaigns_deleted_check" CHECK (("coldoutbox"."campaigns"."deleted_at" is null) = ("coldoutbox"."campaigns"."deleted_by" is null)
      and ("coldoutbox"."campaigns"."deleted_at" is null or ("coldoutbox"."campaigns"."status" = 'archived' and "coldoutbox"."campaigns"."run_state" in ('not_launched', 'cancelled', 'completed'))));