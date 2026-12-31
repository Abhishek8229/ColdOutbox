-- 90-day event totals, so every Results period (7, 14, 30 and 90 days) has them. Backward compatible: the check
-- only widens and older releases write 7, 14 and 30. Recovery: delete rows with period_days = 90 (a refresh
-- reads them again) before restoring the earlier check.
ALTER TABLE "coldoutbox"."analytics_events" DROP CONSTRAINT "analytics_events_period_check";--> statement-breakpoint
ALTER TABLE "coldoutbox"."analytics_events" ADD CONSTRAINT "analytics_events_period_check" CHECK ("coldoutbox"."analytics_events"."period_days" in (7, 14, 30, 90));