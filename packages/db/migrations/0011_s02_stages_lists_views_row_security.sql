-- S02 stages, lists and saved views: the stage reference on leads, default
-- stages for every workspace (existing ones now, new ones when created), and
-- row security with the same rules as the other workspace tables.
--
-- A lead's stage must be a stage of the same workspace. A null stage passes
-- (MATCH SIMPLE), meaning "no stage chosen yet".
ALTER TABLE coldoutbox.leads ADD CONSTRAINT leads_stage_fk FOREIGN KEY (workspace_id, stage_id)
  REFERENCES coldoutbox.lead_stages (workspace_id, id);
--> statement-breakpoint
CREATE FUNCTION coldoutbox.default_lead_stages(ws uuid) RETURNS void
  LANGUAGE sql SET search_path = pg_catalog
  AS $$
    INSERT INTO coldoutbox.lead_stages (workspace_id, name, name_key, kind, position)
    SELECT ws, s.name, lower(s.name), s.kind, s.position
      FROM (VALUES ('Shortlisted', 'open', 1), ('Contacted', 'open', 2), ('Replied', 'open', 3),
                   ('Referred', 'positive', 4), ('Interview', 'positive', 5), ('Offer', 'positive', 6),
                   ('Not a fit', 'closed', 7), ('Closed', 'closed', 8)) AS s(name, kind, position)
    ON CONFLICT (workspace_id, name_key) DO NOTHING
  $$;
--> statement-breakpoint
-- Existing workspaces get the defaults before row security applies to the new
-- table. Workspaces have forced row security, which would hide every row from
-- this migration, so it is lifted for the backfill and restored at once (all in
-- the migration's single transaction).
ALTER TABLE coldoutbox.workspaces NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
SELECT coldoutbox.default_lead_stages(id) FROM coldoutbox.workspaces;
--> statement-breakpoint
ALTER TABLE coldoutbox.workspaces FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- New workspaces get them in the transaction that creates the workspace, which
-- carries that workspace's context, so row security admits the rows.
CREATE FUNCTION coldoutbox.workspaces_seed_stages() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
BEGIN
  PERFORM coldoutbox.default_lead_stages(NEW.id);
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER workspaces_seed_stages AFTER INSERT ON coldoutbox.workspaces
  FOR EACH ROW EXECUTE FUNCTION coldoutbox.workspaces_seed_stages();
--> statement-breakpoint
ALTER TABLE coldoutbox.lead_stages ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.lead_stages FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY lead_stages_workspace ON coldoutbox.lead_stages FOR ALL
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.lead_lists ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.lead_lists FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY lead_lists_workspace ON coldoutbox.lead_lists FOR ALL
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.list_members ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.list_members FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY list_members_workspace ON coldoutbox.list_members FOR ALL
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.saved_views ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.saved_views FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY saved_views_workspace ON coldoutbox.saved_views FOR ALL
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
