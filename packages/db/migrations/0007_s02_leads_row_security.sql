-- S02 row security for imports, leads, sources, tags and the do-not-contact
-- list. Same rules as 0002 and 0004: enabled and forced (the owner role is
-- bound too), default denial, transaction-local context. Every row is
-- reachable only inside its own workspace's context.
--
-- Evidence of where a lead came from (lead_source_rows) is append-only, and
-- do-not-contact entries (suppressions) are never deleted, only withdrawn:
-- neither table has a DELETE policy, and the runtime role's privileges are
-- withdrawn as well (migrate.ts, runtimeGrantStatements).
ALTER TABLE coldoutbox.sources ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.sources FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY sources_workspace ON coldoutbox.sources FOR ALL
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.imports ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.imports FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY imports_workspace ON coldoutbox.imports FOR ALL
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.import_rows ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.import_rows FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY import_rows_workspace ON coldoutbox.import_rows FOR ALL
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.leads ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.leads FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY leads_workspace ON coldoutbox.leads FOR ALL
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.lead_source_rows ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.lead_source_rows FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY lead_source_rows_select ON coldoutbox.lead_source_rows FOR SELECT
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY lead_source_rows_insert ON coldoutbox.lead_source_rows FOR INSERT
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.tags ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.tags FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tags_workspace ON coldoutbox.tags FOR ALL
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.lead_tags ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.lead_tags FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY lead_tags_workspace ON coldoutbox.lead_tags FOR ALL
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.suppressions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.suppressions FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY suppressions_select ON coldoutbox.suppressions FOR SELECT
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY suppressions_insert ON coldoutbox.suppressions FOR INSERT
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY suppressions_update ON coldoutbox.suppressions FOR UPDATE
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
-- A withdrawn entry stays withdrawn, an imported refusal cannot be withdrawn,
-- and nothing but the withdrawal columns can change.
CREATE FUNCTION coldoutbox.suppressions_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
BEGIN
  IF OLD.withdrawn_at IS NOT NULL THEN
    RAISE EXCEPTION 'A withdrawn do-not-contact entry cannot change.' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'suppressions_guard';
  END IF;
  IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id OR NEW.email_hash IS DISTINCT FROM OLD.email_hash
     OR NEW.reason IS DISTINCT FROM OLD.reason OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by OR NEW.import_id IS DISTINCT FROM OLD.import_id
     OR NEW.note IS DISTINCT FROM OLD.note THEN
    RAISE EXCEPTION 'Only the withdrawal of a do-not-contact entry can be recorded.' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'suppressions_guard';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER suppressions_guard BEFORE UPDATE ON coldoutbox.suppressions
  FOR EACH ROW EXECUTE FUNCTION coldoutbox.suppressions_guard();
