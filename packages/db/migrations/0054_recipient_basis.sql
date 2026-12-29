-- Recipient change detection for External AI drafts.
--
-- Backward compatible: one nullable column, so existing drafts stay exactly as they are (null = not written
-- from a recorded export) and the previous release keeps working on this schema, without the new review.
-- Recovery: the column and its check can be dropped without touching any other data.
ALTER TABLE "coldoutbox"."campaign_draft_edits" ADD COLUMN "recipient_basis" jsonb;--> statement-breakpoint
ALTER TABLE "coldoutbox"."campaign_draft_edits" ADD CONSTRAINT "campaign_draft_edits_basis_check" CHECK ("coldoutbox"."campaign_draft_edits"."recipient_basis" is null or (jsonb_typeof("coldoutbox"."campaign_draft_edits"."recipient_basis") = 'object'
        and octet_length("coldoutbox"."campaign_draft_edits"."recipient_basis"::text) <= 65536));