-- S09 row security for installation holds and workspace quarantine.
--
-- installation_state is operational (one row, no customer data). Every role
-- may read it, because the API and the worker must see a maintenance or
-- recovery hold before any outbound handoff, AI request or purchase. Only its
-- owner role may change it (the `ops` commands, which use the owner or
-- administrator connection); migrate.ts withdraws every other privilege from
-- the runtime role.
--
-- workspace_quarantines is customer-related: enabled and forced like every
-- workspace table, default denial, transaction-local workspace context. The
-- runtime role can only read its own workspace's rows (migrate.ts withdraws
-- insert, update and delete). A quarantine keeps its reason and who placed
-- it, and is released once, never deleted.
--
-- Recovery: these policies, triggers and the seed row can be dropped and
-- recreated without touching other data. Dropping the tables of 0031 removes
-- S09 holds and quarantines only; nothing else depends on them.
CREATE POLICY installation_state_read ON coldoutbox.installation_state FOR SELECT
  USING (true);
--> statement-breakpoint
CREATE POLICY installation_state_owner ON coldoutbox.installation_state FOR ALL
  USING (current_user = (SELECT pg_catalog.pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c
                          WHERE c.oid = 'coldoutbox.installation_state'::regclass))
  WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c
                               WHERE c.oid = 'coldoutbox.installation_state'::regclass));
--> statement-breakpoint
ALTER TABLE coldoutbox.installation_state ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.installation_state FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
INSERT INTO coldoutbox.installation_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
--> statement-breakpoint
ALTER TABLE coldoutbox.workspace_quarantines ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.workspace_quarantines FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY workspace_quarantines_select ON coldoutbox.workspace_quarantines FOR SELECT
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY workspace_quarantines_insert ON coldoutbox.workspace_quarantines FOR INSERT
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY workspace_quarantines_update ON coldoutbox.workspace_quarantines FOR UPDATE
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
-- A quarantine keeps its workspace, reason and author, and is released once.
CREATE FUNCTION coldoutbox.workspace_quarantines_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'A quarantine is kept; release it instead.' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'workspace_quarantines_guard';
  END IF;
  IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id OR NEW.reason IS DISTINCT FROM OLD.reason
     OR NEW.reference IS DISTINCT FROM OLD.reference OR NEW.placed_by IS DISTINCT FROM OLD.placed_by
     OR NEW.placed_at IS DISTINCT FROM OLD.placed_at OR OLD.released_at IS NOT NULL THEN
    RAISE EXCEPTION 'A quarantine keeps its reason and is released once.' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'workspace_quarantines_guard';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER workspace_quarantines_guard BEFORE UPDATE OR DELETE ON coldoutbox.workspace_quarantines
  FOR EACH ROW EXECUTE FUNCTION coldoutbox.workspace_quarantines_guard();
