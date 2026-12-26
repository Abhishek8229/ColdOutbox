-- Row security for Compose (manual emails).
--
-- One workspace's data: enabled and forced, with default denial and the
-- transaction-local workspace context, like every other workspace table.
-- Recovery: the policy can be dropped and recreated without touching data.
-- Dropping the table of 0042 removes drafts only; confirmed manual emails stay
-- as send intents of kind 'manual' with their full history.
ALTER TABLE coldoutbox.compose_emails ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.compose_emails FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY compose_emails_workspace ON coldoutbox.compose_emails FOR ALL
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
-- A confirmed email keeps its author and stays linked to an intent; it never returns to a draft.
CREATE FUNCTION coldoutbox.compose_emails_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
BEGIN
  IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'A composed email keeps its workspace and author.' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'compose_emails_guard';
  END IF;
  IF OLD.intent_id IS NOT NULL AND NEW.intent_id IS NULL THEN
    RAISE EXCEPTION 'A confirmed email cannot become a draft again.' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'compose_emails_guard';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER compose_emails_guard BEFORE UPDATE ON coldoutbox.compose_emails
  FOR EACH ROW EXECUTE FUNCTION coldoutbox.compose_emails_guard();
