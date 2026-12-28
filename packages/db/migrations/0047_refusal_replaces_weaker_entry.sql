-- A recipient's own request to stop, read from their reply, replaces a weaker do-not-contact entry (added by
-- hand or by a bounce) without a person acting, so that entry's later withdrawal cannot lift the refusal.
-- Backward compatible: the constraint only widens (a withdrawn entry may now name no person). Recovery:
-- recreate the previous constraint after naming a person on such rows.
ALTER TABLE "coldoutbox"."suppressions" DROP CONSTRAINT "suppressions_withdrawn_check";--> statement-breakpoint
ALTER TABLE "coldoutbox"."suppressions" ADD CONSTRAINT "suppressions_withdrawn_check" CHECK (("coldoutbox"."suppressions"."withdrawn_by" is null or "coldoutbox"."suppressions"."withdrawn_at" is not null) and ("coldoutbox"."suppressions"."withdrawn_at" is null or "coldoutbox"."suppressions"."reason" in ('manual', 'delivery_failure')));