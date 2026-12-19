-- S02 review: planner statistics after a large import without table-wide
-- privileges for the runtime role.
--
-- The worker refreshes statistics on the lead tables inside a large import so
-- the first searches do not plan against empty statistics. Until now the
-- runtime role held MAINTAIN on six tables for that, which also allows
-- VACUUM FULL, CLUSTER, REINDEX and LOCK TABLE. This function, owned by the
-- migration role, runs exactly one ANALYZE on the three tables that need it.
-- The migration runner grants EXECUTE to the runtime role and withdraws
-- MAINTAIN (see runtimeGrants in src/migrate.ts).
--
-- Recovery: dropping the function is safe; the worker then fails its large
-- imports with a permission error until the grant is restored, and nothing
-- else uses it.
CREATE FUNCTION coldoutbox.refresh_lead_statistics() RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
  BEGIN
    ANALYZE coldoutbox.leads, coldoutbox.lead_source_rows, coldoutbox.lead_tags;
  END;
  $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION coldoutbox.refresh_lead_statistics() FROM PUBLIC;
