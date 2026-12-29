-- S06 row security for dispatch: the workspace stop and limit, send intents,
-- attempts, the cross-workspace schedule, outreach claims, notifications,
-- interested handoffs, placement test addresses and results, and opt-out
-- tokens. Same rules as every earlier workspace table: enabled and forced,
-- default denial, transaction-local context.
--
-- Two narrow exceptions, each limited to what it needs:
--   coldoutbox.scheduler = 'on'          the worker's dispatcher reads
--                                        send_schedule (intent and workspace
--                                        IDs and due times, nothing else)
--                                        across workspaces, then works on each
--                                        intent inside its own workspace.
--   coldoutbox.opt_out_token_hash        a recipient's one-click opt-out finds
--                                        its token by the SHA-256 of the token
--                                        it holds, before any workspace is set.
--
-- History is kept: intents, attempts, claims, notifications, handoffs,
-- placement tests and tokens are never deleted by the runtime role
-- (migrate.ts withdraws the privileges too). Guards keep the identity of an
-- intent and of an attempt fixed, an attempt's outcome is recorded once, and a
-- final intent (sent, failed, cancelled) never changes again.
--
-- Recovery: these policies, triggers and functions can be dropped and
-- recreated without touching data. Dropping the tables of 0024 removes S06
-- sending history only; campaigns, leads, the do-not-contact list, holds and
-- mailboxes are not affected.
CREATE FUNCTION coldoutbox.ctx_opt_out_token_hash() RETURNS text
  LANGUAGE sql STABLE SET search_path = pg_catalog
  AS $$ SELECT nullif(current_setting('coldoutbox.opt_out_token_hash', true), '') $$;
--> statement-breakpoint
ALTER TABLE coldoutbox.workspace_sending ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.workspace_sending FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY workspace_sending_select ON coldoutbox.workspace_sending FOR SELECT
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY workspace_sending_insert ON coldoutbox.workspace_sending FOR INSERT
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY workspace_sending_update ON coldoutbox.workspace_sending FOR UPDATE
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.send_intents ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.send_intents FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY send_intents_select ON coldoutbox.send_intents FOR SELECT
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY send_intents_insert ON coldoutbox.send_intents FOR INSERT
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY send_intents_update ON coldoutbox.send_intents FOR UPDATE
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.send_attempts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.send_attempts FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY send_attempts_select ON coldoutbox.send_attempts FOR SELECT
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY send_attempts_insert ON coldoutbox.send_attempts FOR INSERT
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY send_attempts_update ON coldoutbox.send_attempts FOR UPDATE
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.send_schedule ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.send_schedule FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY send_schedule_select ON coldoutbox.send_schedule FOR SELECT
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY send_schedule_scheduler ON coldoutbox.send_schedule FOR SELECT
  USING ((SELECT coldoutbox.ctx_scheduler()));
--> statement-breakpoint
CREATE POLICY send_schedule_insert ON coldoutbox.send_schedule FOR INSERT
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY send_schedule_update ON coldoutbox.send_schedule FOR UPDATE
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY send_schedule_delete ON coldoutbox.send_schedule FOR DELETE
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.outreach_claims ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.outreach_claims FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY outreach_claims_select ON coldoutbox.outreach_claims FOR SELECT
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY outreach_claims_insert ON coldoutbox.outreach_claims FOR INSERT
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY outreach_claims_update ON coldoutbox.outreach_claims FOR UPDATE
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.notifications ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.notifications FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY notifications_select ON coldoutbox.notifications FOR SELECT
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY notifications_insert ON coldoutbox.notifications FOR INSERT
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY notifications_update ON coldoutbox.notifications FOR UPDATE
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.conversation_handoffs ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.conversation_handoffs FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY conversation_handoffs_select ON coldoutbox.conversation_handoffs FOR SELECT
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY conversation_handoffs_insert ON coldoutbox.conversation_handoffs FOR INSERT
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.placement_test_addresses ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.placement_test_addresses FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY placement_test_addresses_select ON coldoutbox.placement_test_addresses FOR SELECT
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY placement_test_addresses_insert ON coldoutbox.placement_test_addresses FOR INSERT
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY placement_test_addresses_update ON coldoutbox.placement_test_addresses FOR UPDATE
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.placement_tests ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.placement_tests FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY placement_tests_select ON coldoutbox.placement_tests FOR SELECT
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY placement_tests_insert ON coldoutbox.placement_tests FOR INSERT
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY placement_tests_update ON coldoutbox.placement_tests FOR UPDATE
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.opt_out_tokens ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.opt_out_tokens FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY opt_out_tokens_select ON coldoutbox.opt_out_tokens FOR SELECT
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id())
         OR token_hash = (SELECT coldoutbox.ctx_opt_out_token_hash()));
--> statement-breakpoint
CREATE POLICY opt_out_tokens_insert ON coldoutbox.opt_out_tokens FOR INSERT
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY opt_out_tokens_update ON coldoutbox.opt_out_tokens FOR UPDATE
  USING (token_hash = (SELECT coldoutbox.ctx_opt_out_token_hash()))
  WITH CHECK (token_hash = (SELECT coldoutbox.ctx_opt_out_token_hash()));
--> statement-breakpoint
-- An intent keeps its identity, and a final intent never changes again.
CREATE FUNCTION coldoutbox.send_intents_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
BEGIN
  IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.campaign_id IS DISTINCT FROM OLD.campaign_id OR NEW.lead_id IS DISTINCT FROM OLD.lead_id
     OR NEW.step IS DISTINCT FROM OLD.step OR NEW.operation_key IS DISTINCT FROM OLD.operation_key
     OR NEW.mailbox_id IS DISTINCT FROM OLD.mailbox_id OR NEW.recipient_email IS DISTINCT FROM OLD.recipient_email
     OR NEW.email_hash IS DISTINCT FROM OLD.email_hash OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'A send intent cannot change its workspace, step, mailbox or recipient.' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'send_intents_guard';
  END IF;
  IF OLD.status IN ('sent', 'failed', 'cancelled') AND (NEW.status IS DISTINCT FROM OLD.status
     OR NEW.reserved_at IS DISTINCT FROM OLD.reserved_at OR NEW.subject IS DISTINCT FROM OLD.subject
     OR NEW.body IS DISTINCT FROM OLD.body) THEN
    RAISE EXCEPTION 'A sent, refused or cancelled message is final.' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'send_intents_guard';
  END IF;
  IF OLD.submitted_at IS NOT NULL AND (NEW.subject IS DISTINCT FROM OLD.subject OR NEW.body IS DISTINCT FROM OLD.body
     OR NEW.fingerprint IS DISTINCT FROM OLD.fingerprint) THEN
    RAISE EXCEPTION 'A message that was handed to a provider cannot change.' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'send_intents_guard';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER send_intents_guard BEFORE UPDATE ON coldoutbox.send_intents
  FOR EACH ROW EXECUTE FUNCTION coldoutbox.send_intents_guard();
--> statement-breakpoint
-- An attempt's outcome is recorded once.
CREATE FUNCTION coldoutbox.send_attempts_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
BEGIN
  IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id OR NEW.intent_id IS DISTINCT FROM OLD.intent_id
     OR NEW.attempt_no IS DISTINCT FROM OLD.attempt_no OR NEW.started_at IS DISTINCT FROM OLD.started_at
     OR NEW.stop_version IS DISTINCT FROM OLD.stop_version OR OLD.outcome IS NOT NULL THEN
    RAISE EXCEPTION 'A send attempt records its outcome once and never changes otherwise.' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'send_attempts_guard';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER send_attempts_guard BEFORE UPDATE ON coldoutbox.send_attempts
  FOR EACH ROW EXECUTE FUNCTION coldoutbox.send_attempts_guard();
--> statement-breakpoint
-- A claim is released once and otherwise stays as it was made.
CREATE FUNCTION coldoutbox.outreach_claims_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
BEGIN
  IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id OR NEW.email_hash IS DISTINCT FROM OLD.email_hash
     OR NEW.campaign_id IS DISTINCT FROM OLD.campaign_id OR NEW.lead_id IS DISTINCT FROM OLD.lead_id
     OR NEW.claimed_at IS DISTINCT FROM OLD.claimed_at OR OLD.released_at IS NOT NULL THEN
    RAISE EXCEPTION 'An outreach claim can only be released, once.' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'outreach_claims_guard';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER outreach_claims_guard BEFORE UPDATE ON coldoutbox.outreach_claims
  FOR EACH ROW EXECUTE FUNCTION coldoutbox.outreach_claims_guard();
--> statement-breakpoint
-- A token is used once and never moves to another address or workspace.
CREATE FUNCTION coldoutbox.opt_out_tokens_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
BEGIN
  IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id OR NEW.email_hash IS DISTINCT FROM OLD.email_hash
     OR NEW.intent_id IS DISTINCT FROM OLD.intent_id OR NEW.token_hash IS DISTINCT FROM OLD.token_hash
     OR OLD.used_at IS NOT NULL THEN
    RAISE EXCEPTION 'An opt-out token can only be marked used, once.' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'opt_out_tokens_guard';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER opt_out_tokens_guard BEFORE UPDATE ON coldoutbox.opt_out_tokens
  FOR EACH ROW EXECUTE FUNCTION coldoutbox.opt_out_tokens_guard();
