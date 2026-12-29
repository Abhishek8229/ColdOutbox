-- Planner statistics after a large launch, so the first mailbox syncs do not plan reply lookups against
-- empty statistics (the same approach as 0013, and without table-wide privileges for the runtime role).
-- Recovery: dropping the function is safe; launches then skip nothing but fail to refresh until restored.
CREATE FUNCTION coldoutbox.refresh_send_statistics() RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
  BEGIN
    ANALYZE coldoutbox.send_intents, coldoutbox.send_schedule, coldoutbox.outreach_claims;
  END;
  $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION coldoutbox.refresh_send_statistics() FROM PUBLIC;