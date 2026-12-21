-- S04 row security for recipient history, holds, sender domains and
-- workspace integrations. Same rules as every earlier workspace table:
-- enabled and forced (the owner role is bound too), default denial,
-- transaction-local context. Every row is reachable only inside its own
-- workspace's context.
--
-- Recipient events are append-only (no UPDATE or DELETE policy; the runtime
-- role's privileges are withdrawn too, migrate.ts). Holds are never deleted:
-- they are released, and a trigger keeps everything but the release, the
-- return date and the latest event fixed.
--
-- Recovery: these policies, triggers and functions can be dropped and
-- recreated without touching data. Dropping the tables of 0020 removes S04
-- history and holds only; leads, do-not-contact entries, mailboxes and the
-- activity history are not affected.
ALTER TABLE coldoutbox.recipient_events ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.recipient_events FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY recipient_events_select ON coldoutbox.recipient_events FOR SELECT
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY recipient_events_insert ON coldoutbox.recipient_events FOR INSERT
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.protection_holds ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.protection_holds FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY protection_holds_select ON coldoutbox.protection_holds FOR SELECT
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY protection_holds_insert ON coldoutbox.protection_holds FOR INSERT
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY protection_holds_update ON coldoutbox.protection_holds FOR UPDATE
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE FUNCTION coldoutbox.protection_holds_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
BEGIN
  IF OLD.released_at IS NOT NULL THEN
    RAISE EXCEPTION 'A released hold cannot change.' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'protection_holds_guard';
  END IF;
  IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id OR NEW.scope IS DISTINCT FROM OLD.scope
     OR NEW.target_key IS DISTINCT FROM OLD.target_key OR NEW.reason IS DISTINCT FROM OLD.reason
     OR NEW.source IS DISTINCT FROM OLD.source OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by OR NEW.note IS DISTINCT FROM OLD.note THEN
    RAISE EXCEPTION 'Only the release, return date or latest report of a hold can change.'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'protection_holds_guard';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER protection_holds_guard BEFORE UPDATE ON coldoutbox.protection_holds
  FOR EACH ROW EXECUTE FUNCTION coldoutbox.protection_holds_guard();
--> statement-breakpoint
ALTER TABLE coldoutbox.sender_domains ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.sender_domains FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY sender_domains_workspace ON coldoutbox.sender_domains FOR ALL
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.workspace_integrations ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.workspace_integrations FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY workspace_integrations_workspace ON coldoutbox.workspace_integrations FOR ALL
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
-- The do-not-contact guard of 0007 also keeps the new event link fixed.
CREATE OR REPLACE FUNCTION coldoutbox.suppressions_guard() RETURNS trigger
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
     OR NEW.note IS DISTINCT FROM OLD.note OR NEW.event_id IS DISTINCT FROM OLD.event_id THEN
    RAISE EXCEPTION 'Only the withdrawal of a do-not-contact entry can be recorded.' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'suppressions_guard';
  END IF;
  RETURN NEW;
END
$$;
