-- S01 row security for invitations and the activity history, and the
-- last-owner guard. Same rules as 0002_s01_row_security.sql: enabled and
-- forced, default denial, transaction-local context.
--
-- New context setting:
--   coldoutbox.invitation_token_hash   SHA-256 of an invitation link's secret
ALTER TABLE coldoutbox.invitations ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.invitations FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- Owners work with invitations inside their workspace context. The invited
-- person reaches exactly one invitation, by the secret in the link.
CREATE POLICY invitations_select ON coldoutbox.invitations FOR SELECT USING (
  workspace_id = (SELECT coldoutbox.ctx_workspace_id())
  OR token_hash = (SELECT coldoutbox.ctx_text('coldoutbox.invitation_token_hash'))
);
--> statement-breakpoint
CREATE POLICY invitations_insert ON coldoutbox.invitations FOR INSERT WITH CHECK (
  workspace_id = (SELECT coldoutbox.ctx_workspace_id())
);
--> statement-breakpoint
CREATE POLICY invitations_update ON coldoutbox.invitations FOR UPDATE
  USING (
    workspace_id = (SELECT coldoutbox.ctx_workspace_id())
    OR token_hash = (SELECT coldoutbox.ctx_text('coldoutbox.invitation_token_hash')))
  WITH CHECK (
    workspace_id = (SELECT coldoutbox.ctx_workspace_id())
    OR token_hash = (SELECT coldoutbox.ctx_text('coldoutbox.invitation_token_hash')));
--> statement-breakpoint
ALTER TABLE coldoutbox.activity_events ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.activity_events FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- Append-only: no UPDATE or DELETE policy exists, so with forced row security
-- no role that is bound by it can change or remove an entry.
CREATE POLICY activity_events_select ON coldoutbox.activity_events FOR SELECT USING (
  workspace_id = (SELECT coldoutbox.ctx_workspace_id())
);
--> statement-breakpoint
CREATE POLICY activity_events_insert ON coldoutbox.activity_events FOR INSERT WITH CHECK (
  workspace_id = (SELECT coldoutbox.ctx_workspace_id())
);
--> statement-breakpoint
-- A workspace never ends a transaction without an owner. Checked at commit, so
-- a transfer that demotes one owner and promotes another in either order passes.
-- The API also refuses these changes under a workspace lock; this is the
-- backstop if a code path forgets.
CREATE FUNCTION coldoutbox.memberships_keep_owner() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
BEGIN
  IF OLD.role = 'owner'
     AND EXISTS (SELECT 1 FROM coldoutbox.memberships m WHERE m.workspace_id = OLD.workspace_id)
     AND NOT EXISTS (
       SELECT 1 FROM coldoutbox.memberships m WHERE m.workspace_id = OLD.workspace_id AND m.role = 'owner')
  THEN
    RAISE EXCEPTION 'A workspace must keep at least one owner.' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'memberships_keep_owner';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER memberships_keep_owner
  AFTER UPDATE OF role OR DELETE ON coldoutbox.memberships
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION coldoutbox.memberships_keep_owner();
