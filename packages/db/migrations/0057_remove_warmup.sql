-- Removes the cancelled warm-up feature (0055, 0056). Those migrations may be applied already, so they are
-- kept and undone here. Earlier manual placement tests, their recorded results and the do-not-contact list
-- are untouched.
--
-- Before the drops: queued scheduled tests are cancelled so that nothing sends them later; test addresses
-- that were disabled, or are personal Gmail (accepted only by warm-up), are marked removed; a Promotions
-- result becomes "another tab". Forced row security would hide every row from this migration, so it is
-- lifted on these tables and restored at once, all in the migration's single transaction.
--
-- Contract migration: the release that added warm-up cannot run on this schema, so this release raises the
-- compatibility floor to 58. Recovery: restore the pre-upgrade backup.
ALTER TABLE coldoutbox.send_intents NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE coldoutbox.send_schedule NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE coldoutbox.placement_tests NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE coldoutbox.placement_test_addresses NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
UPDATE coldoutbox.send_intents i SET status = 'cancelled', reason = 'cancelled_by_user', updated_at = now()
  FROM coldoutbox.placement_tests t
 WHERE t.workspace_id = i.workspace_id AND t.intent_id = i.id AND t.schedule_revision IS NOT NULL
   AND i.status IN ('waiting', 'scheduled', 'held');--> statement-breakpoint
DELETE FROM coldoutbox.send_schedule s USING coldoutbox.placement_tests t
 WHERE t.workspace_id = s.workspace_id AND t.intent_id = s.intent_id AND t.schedule_revision IS NOT NULL;--> statement-breakpoint
UPDATE coldoutbox.placement_test_addresses SET removed_at = now(), removed_by = added_by
 WHERE removed_at IS NULL
   AND (disabled_at IS NOT NULL OR address LIKE '%@gmail.com' OR address LIKE '%@googlemail.com');--> statement-breakpoint
ALTER TABLE "coldoutbox"."placement_tests" DROP CONSTRAINT "placement_tests_observed_check";--> statement-breakpoint
UPDATE coldoutbox.placement_tests SET observed_folder = 'other_tab' WHERE observed_folder = 'promotions';--> statement-breakpoint
ALTER TABLE coldoutbox.send_intents FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE coldoutbox.send_schedule FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE coldoutbox.placement_tests FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE coldoutbox.placement_test_addresses FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "coldoutbox"."mailbox_ramps" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "coldoutbox"."warmup_schedules" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE "coldoutbox"."mailbox_ramps" CASCADE;--> statement-breakpoint
DROP TABLE "coldoutbox"."warmup_schedules" CASCADE;--> statement-breakpoint
ALTER TABLE "coldoutbox"."placement_test_addresses" DROP CONSTRAINT "placement_test_addresses_label_check";--> statement-breakpoint
ALTER TABLE "coldoutbox"."mail_conversations" DROP COLUMN "warmup";--> statement-breakpoint
ALTER TABLE "coldoutbox"."placement_test_addresses" DROP COLUMN "label";--> statement-breakpoint
ALTER TABLE "coldoutbox"."placement_test_addresses" DROP COLUMN "consent_at";--> statement-breakpoint
ALTER TABLE "coldoutbox"."placement_test_addresses" DROP COLUMN "consent_by";--> statement-breakpoint
ALTER TABLE "coldoutbox"."placement_test_addresses" DROP COLUMN "disabled_at";--> statement-breakpoint
ALTER TABLE "coldoutbox"."placement_tests" DROP COLUMN "schedule_revision";--> statement-breakpoint
ALTER TABLE "coldoutbox"."placement_tests" ADD CONSTRAINT "placement_tests_observed_check" CHECK (("coldoutbox"."placement_tests"."observed_at" is null) = ("coldoutbox"."placement_tests"."observed_folder" is null)
      and ("coldoutbox"."placement_tests"."observed_folder" is null or "coldoutbox"."placement_tests"."observed_folder" in ('inbox', 'primary', 'other_tab', 'spam', 'not_found'))
      and coalesce("coldoutbox"."placement_tests"."spf", 'not_checked') in ('pass', 'fail', 'none', 'not_checked')
      and coalesce("coldoutbox"."placement_tests"."dkim", 'not_checked') in ('pass', 'fail', 'none', 'not_checked')
      and coalesce("coldoutbox"."placement_tests"."dmarc", 'not_checked') in ('pass', 'fail', 'none', 'not_checked')
      and coalesce(char_length("coldoutbox"."placement_tests"."note"), 0) <= 300 and coalesce(char_length("coldoutbox"."placement_tests"."test_provider"), 0) <= 40);