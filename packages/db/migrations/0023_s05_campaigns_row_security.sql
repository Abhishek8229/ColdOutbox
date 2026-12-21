-- S05 row security for campaigns, revisions, enrollments, hand edits,
-- approval decisions, warning acknowledgments and permission evidence. Same
-- rules as every earlier workspace table: enabled and forced (the owner role
-- is bound too), default denial, transaction-local context. Every row is
-- reachable only inside its own workspace's context.
--
-- History is append-only: revisions, hand edits, decisions and
-- acknowledgments have no UPDATE or DELETE policy, and the runtime role's
-- privileges are withdrawn too (migrate.ts). Campaigns are archived and
-- enrollments removed by marking them, never deleted. Permission evidence is
-- withdrawn, never deleted; a trigger keeps everything but the withdrawal
-- fixed.
--
-- Recovery: these policies, triggers and functions can be dropped and
-- recreated without touching data. Dropping the tables of 0022 removes S05
-- campaigns and their history only; leads, do-not-contact entries, holds,
-- mailboxes and the activity history are not affected.
ALTER TABLE coldoutbox.campaigns ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.campaigns FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY campaigns_select ON coldoutbox.campaigns FOR SELECT
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY campaigns_insert ON coldoutbox.campaigns FOR INSERT
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY campaigns_update ON coldoutbox.campaigns FOR UPDATE
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.campaign_revisions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.campaign_revisions FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY campaign_revisions_select ON coldoutbox.campaign_revisions FOR SELECT
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY campaign_revisions_insert ON coldoutbox.campaign_revisions FOR INSERT
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.campaign_enrollments ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.campaign_enrollments FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY campaign_enrollments_select ON coldoutbox.campaign_enrollments FOR SELECT
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY campaign_enrollments_insert ON coldoutbox.campaign_enrollments FOR INSERT
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY campaign_enrollments_update ON coldoutbox.campaign_enrollments FOR UPDATE
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.campaign_draft_edits ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.campaign_draft_edits FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY campaign_draft_edits_select ON coldoutbox.campaign_draft_edits FOR SELECT
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY campaign_draft_edits_insert ON coldoutbox.campaign_draft_edits FOR INSERT
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.campaign_decisions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.campaign_decisions FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY campaign_decisions_select ON coldoutbox.campaign_decisions FOR SELECT
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY campaign_decisions_insert ON coldoutbox.campaign_decisions FOR INSERT
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.campaign_acknowledgments ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.campaign_acknowledgments FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY campaign_acknowledgments_select ON coldoutbox.campaign_acknowledgments FOR SELECT
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY campaign_acknowledgments_insert ON coldoutbox.campaign_acknowledgments FOR INSERT
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.contact_permissions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.contact_permissions FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY contact_permissions_select ON coldoutbox.contact_permissions FOR SELECT
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY contact_permissions_insert ON coldoutbox.contact_permissions FOR INSERT
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY contact_permissions_update ON coldoutbox.contact_permissions FOR UPDATE
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE FUNCTION coldoutbox.contact_permissions_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
BEGIN
  IF OLD.withdrawn_at IS NOT NULL THEN
    RAISE EXCEPTION 'Withdrawn permission evidence cannot change.' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'contact_permissions_guard';
  END IF;
  IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id OR NEW.email_hash IS DISTINCT FROM OLD.email_hash
     OR NEW.basis IS DISTINCT FROM OLD.basis OR NEW.reference IS DISTINCT FROM OLD.reference
     OR NEW.review_on IS DISTINCT FROM OLD.review_on OR NEW.recorded_by IS DISTINCT FROM OLD.recorded_by
     OR NEW.recorded_at IS DISTINCT FROM OLD.recorded_at THEN
    RAISE EXCEPTION 'Only the withdrawal of permission evidence can be recorded.' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'contact_permissions_guard';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER contact_permissions_guard BEFORE UPDATE ON coldoutbox.contact_permissions
  FOR EACH ROW EXECUTE FUNCTION coldoutbox.contact_permissions_guard();
--> statement-breakpoint
-- An enrollment keeps its campaign, lead and first source; only removal and re-adding change it.
CREATE FUNCTION coldoutbox.campaign_enrollments_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
BEGIN
  IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id OR NEW.campaign_id IS DISTINCT FROM OLD.campaign_id
     OR NEW.lead_id IS DISTINCT FROM OLD.lead_id THEN
    RAISE EXCEPTION 'An enrollment cannot move to another campaign or lead.' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'campaign_enrollments_guard';
  END IF;
  IF NEW.added_seq < OLD.added_seq THEN
    RAISE EXCEPTION 'An enrollment cannot go back in the change history.' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'campaign_enrollments_guard';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER campaign_enrollments_guard BEFORE UPDATE ON coldoutbox.campaign_enrollments
  FOR EACH ROW EXECUTE FUNCTION coldoutbox.campaign_enrollments_guard();
--> statement-breakpoint
-- The change counter only moves forward, so a decision made before a change can never count again.
CREATE FUNCTION coldoutbox.campaigns_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
BEGIN
  IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'A campaign cannot move to another workspace.' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'campaigns_guard';
  END IF;
  IF NEW.change_seq < OLD.change_seq OR NEW.revision < OLD.revision THEN
    RAISE EXCEPTION 'A campaign''s revision and change counter only move forward.' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'campaigns_guard';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER campaigns_guard BEFORE UPDATE ON coldoutbox.campaigns
  FOR EACH ROW EXECUTE FUNCTION coldoutbox.campaigns_guard();
