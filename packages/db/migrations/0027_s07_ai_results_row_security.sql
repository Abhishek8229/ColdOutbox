-- S07 row security for results, A/B variants and optional AI: variant
-- assignments, writing samples, the workspace's own AI provider key, AI
-- settings and tasks, company research and its facts, reply labels and
-- recorded outcomes. Same rules as every earlier workspace table: enabled and
-- forced, default denial, transaction-local context. No cross-workspace
-- exception is added.
--
-- History is kept: assignments and reply labels are append-only, tasks,
-- samples, research and outcomes are never deleted by the runtime role
-- (migrate.ts withdraws the privileges too). Only a provider key can be
-- deleted, which removes the sealed value. Guards keep an assignment's
-- variant on every intent, an AI task's payer and target fixed, a finished
-- task final, a removed sample's text gone and a research fact's text and
-- source unchanged.
--
-- Recovery: these policies, triggers and functions can be dropped and
-- recreated without touching data. Dropping the tables of 0026 removes S07
-- data only; campaigns, intents, leads, the do-not-contact list and holds are
-- not affected (the two new intent columns are nullable).
ALTER TABLE coldoutbox.campaign_variant_assignments ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.campaign_variant_assignments FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY campaign_variant_assignments_select ON coldoutbox.campaign_variant_assignments FOR SELECT
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY campaign_variant_assignments_insert ON coldoutbox.campaign_variant_assignments FOR INSERT
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.writing_samples ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.writing_samples FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY writing_samples_select ON coldoutbox.writing_samples FOR SELECT
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY writing_samples_insert ON coldoutbox.writing_samples FOR INSERT
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY writing_samples_update ON coldoutbox.writing_samples FOR UPDATE
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.ai_credentials ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.ai_credentials FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY ai_credentials_select ON coldoutbox.ai_credentials FOR SELECT
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY ai_credentials_insert ON coldoutbox.ai_credentials FOR INSERT
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY ai_credentials_update ON coldoutbox.ai_credentials FOR UPDATE
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY ai_credentials_delete ON coldoutbox.ai_credentials FOR DELETE
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.ai_settings ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.ai_settings FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY ai_settings_select ON coldoutbox.ai_settings FOR SELECT
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY ai_settings_insert ON coldoutbox.ai_settings FOR INSERT
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY ai_settings_update ON coldoutbox.ai_settings FOR UPDATE
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.ai_tasks ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.ai_tasks FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY ai_tasks_select ON coldoutbox.ai_tasks FOR SELECT
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY ai_tasks_insert ON coldoutbox.ai_tasks FOR INSERT
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY ai_tasks_update ON coldoutbox.ai_tasks FOR UPDATE
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.company_research ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.company_research FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY company_research_select ON coldoutbox.company_research FOR SELECT
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY company_research_insert ON coldoutbox.company_research FOR INSERT
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY company_research_update ON coldoutbox.company_research FOR UPDATE
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.research_facts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.research_facts FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY research_facts_select ON coldoutbox.research_facts FOR SELECT
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY research_facts_insert ON coldoutbox.research_facts FOR INSERT
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY research_facts_update ON coldoutbox.research_facts FOR UPDATE
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.reply_labels ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.reply_labels FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY reply_labels_select ON coldoutbox.reply_labels FOR SELECT
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY reply_labels_insert ON coldoutbox.reply_labels FOR INSERT
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.contact_outcomes ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.contact_outcomes FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY contact_outcomes_select ON coldoutbox.contact_outcomes FOR SELECT
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY contact_outcomes_insert ON coldoutbox.contact_outcomes FOR INSERT
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY contact_outcomes_update ON coldoutbox.contact_outcomes FOR UPDATE
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
-- Every campaign intent of a person in an experiment carries the variant written down for them, and keeps it.
CREATE FUNCTION coldoutbox.send_intents_variant_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.variant IS DISTINCT FROM OLD.variant OR NEW.experiment_id IS DISTINCT FROM OLD.experiment_id) THEN
    RAISE EXCEPTION 'A message keeps the A/B variant it was planned with.' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'send_intents_variant_guard';
  END IF;
  IF TG_OP = 'INSERT' AND NEW.variant IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM coldoutbox.campaign_variant_assignments a
        WHERE a.workspace_id = NEW.workspace_id AND a.campaign_id = NEW.campaign_id
          AND a.experiment_id = NEW.experiment_id AND a.lead_id = NEW.lead_id AND a.variant = NEW.variant) THEN
    RAISE EXCEPTION 'A message must use the A/B variant allocated to its recipient.' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'send_intents_variant_guard';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER send_intents_variant_guard BEFORE INSERT OR UPDATE ON coldoutbox.send_intents
  FOR EACH ROW EXECUTE FUNCTION coldoutbox.send_intents_variant_guard();
--> statement-breakpoint
-- A sample can only be removed, once, and removing it deletes its text.
CREATE FUNCTION coldoutbox.writing_samples_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
BEGIN
  IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR OLD.removed_at IS NOT NULL OR NEW.removed_at IS NULL THEN
    RAISE EXCEPTION 'A writing sample can only be removed, once.' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'writing_samples_guard';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER writing_samples_guard BEFORE UPDATE ON coldoutbox.writing_samples
  FOR EACH ROW EXECUTE FUNCTION coldoutbox.writing_samples_guard();
--> statement-breakpoint
-- An AI task keeps its payer, provider and target, and a finished task is final.
CREATE FUNCTION coldoutbox.ai_tasks_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
BEGIN
  IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.payer IS DISTINCT FROM OLD.payer OR NEW.provider IS DISTINCT FROM OLD.provider
     OR NEW.operation_key IS DISTINCT FROM OLD.operation_key OR NEW.campaign_id IS DISTINCT FROM OLD.campaign_id
     OR NEW.lead_id IS DISTINCT FROM OLD.lead_id OR NEW.step IS DISTINCT FROM OLD.step
     OR NEW.message_id IS DISTINCT FROM OLD.message_id OR NEW.requested_by IS DISTINCT FROM OLD.requested_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'An AI task cannot change its payer, provider or target.' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'ai_tasks_guard';
  END IF;
  IF OLD.status IN ('succeeded', 'failed') THEN
    RAISE EXCEPTION 'A finished AI task is final.' USING ERRCODE = 'check_violation', CONSTRAINT = 'ai_tasks_guard';
  END IF;
  IF OLD.provider_task_id IS NOT NULL AND NEW.provider_task_id IS DISTINCT FROM OLD.provider_task_id THEN
    RAISE EXCEPTION 'An AI task keeps its provider task.' USING ERRCODE = 'check_violation', CONSTRAINT = 'ai_tasks_guard';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER ai_tasks_guard BEFORE UPDATE ON coldoutbox.ai_tasks
  FOR EACH ROW EXECUTE FUNCTION coldoutbox.ai_tasks_guard();
--> statement-breakpoint
-- A research fact keeps the sentence and source it was found with; only the decision changes.
CREATE FUNCTION coldoutbox.research_facts_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
BEGIN
  IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id OR NEW.research_id IS DISTINCT FROM OLD.research_id
     OR NEW.company_key IS DISTINCT FROM OLD.company_key OR NEW.text IS DISTINCT FROM OLD.text
     OR NEW.source_url IS DISTINCT FROM OLD.source_url OR NEW.retrieved_at IS DISTINCT FROM OLD.retrieved_at THEN
    RAISE EXCEPTION 'A research fact keeps its text and source.' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'research_facts_guard';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER research_facts_guard BEFORE UPDATE ON coldoutbox.research_facts
  FOR EACH ROW EXECUTE FUNCTION coldoutbox.research_facts_guard();
--> statement-breakpoint
-- An outcome can only be withdrawn, once.
CREATE FUNCTION coldoutbox.contact_outcomes_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
BEGIN
  IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id OR NEW.lead_id IS DISTINCT FROM OLD.lead_id
     OR NEW.campaign_id IS DISTINCT FROM OLD.campaign_id OR NEW.outcome IS DISTINCT FROM OLD.outcome
     OR NEW.note IS DISTINCT FROM OLD.note OR NEW.recorded_by IS DISTINCT FROM OLD.recorded_by
     OR NEW.recorded_at IS DISTINCT FROM OLD.recorded_at OR OLD.withdrawn_at IS NOT NULL THEN
    RAISE EXCEPTION 'A recorded outcome can only be withdrawn, once.' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'contact_outcomes_guard';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER contact_outcomes_guard BEFORE UPDATE ON coldoutbox.contact_outcomes
  FOR EACH ROW EXECUTE FUNCTION coldoutbox.contact_outcomes_guard();
