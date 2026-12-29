-- S08 row security, guards and budget functions for the hosted trial,
-- drafting units, the operator's hosted AI budget and one-time purchases.
--
-- Workspace tables (credit balances and entries, orders, payment events,
-- refunds and disputes) follow every earlier rule: row security enabled and
-- forced, default denial, transaction-local context, no cross-workspace
-- exception. A payment notice arrives without a session, so one extra policy
-- lets it read exactly one order by its ID (coldoutbox.payment_order_id);
-- the handler then sets that order's workspace and continues under the
-- normal policies.
--
-- The trial grants and the budget tables span workspaces by design: a trial
-- is once per Google identity and network, and the operator's money is one
-- pot. Their row security is enabled but not forced, so the runtime role sees
-- only its own trial grant and nothing of the budget, while the owner-owned
-- functions below (SECURITY DEFINER, fixed search path, EXECUTE granted by
-- migrate.ts) can check uniqueness and totals. They return codes and sums,
-- never another user's row.
--
-- History is kept: credit entries and payment events are append-only (also
-- enforced by a trigger), orders keep their pack, amount and references, a
-- paid order never returns to unpaid, and a trial grant can only lose its
-- network digest when its retention ends.
--
-- Recovery: policies, triggers and functions can be dropped and recreated
-- without touching data. Dropping the tables of 0028 removes S08 data only;
-- the two new ai_tasks columns have defaults and S07 tasks are unchanged.
ALTER TABLE coldoutbox.credit_balances ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.credit_balances FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY credit_balances_select ON coldoutbox.credit_balances FOR SELECT
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY credit_balances_insert ON coldoutbox.credit_balances FOR INSERT
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY credit_balances_update ON coldoutbox.credit_balances FOR UPDATE
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.credit_entries ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.credit_entries FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY credit_entries_select ON coldoutbox.credit_entries FOR SELECT
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY credit_entries_insert ON coldoutbox.credit_entries FOR INSERT
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.payment_orders ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.payment_orders FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY payment_orders_select ON coldoutbox.payment_orders FOR SELECT
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
-- A verified payment notice names one order; only that order is visible to find its workspace.
CREATE POLICY payment_orders_select_by_notice ON coldoutbox.payment_orders FOR SELECT
  USING (id::text = (SELECT coldoutbox.ctx_text('coldoutbox.payment_order_id')));
--> statement-breakpoint
CREATE POLICY payment_orders_insert ON coldoutbox.payment_orders FOR INSERT
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY payment_orders_update ON coldoutbox.payment_orders FOR UPDATE
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.payment_events ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.payment_events FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY payment_events_select ON coldoutbox.payment_events FOR SELECT
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY payment_events_insert ON coldoutbox.payment_events FOR INSERT
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.payment_refunds ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.payment_refunds FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY payment_refunds_select ON coldoutbox.payment_refunds FOR SELECT
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY payment_refunds_insert ON coldoutbox.payment_refunds FOR INSERT
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.payment_disputes ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.payment_disputes FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY payment_disputes_select ON coldoutbox.payment_disputes FOR SELECT
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY payment_disputes_insert ON coldoutbox.payment_disputes FOR INSERT
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY payment_disputes_update ON coldoutbox.payment_disputes FOR UPDATE
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
-- Trial grants: a person sees and creates only their own, in the workspace of the request.
ALTER TABLE coldoutbox.trial_grants ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY trial_grants_select ON coldoutbox.trial_grants FOR SELECT
  USING (user_id = (SELECT coldoutbox.ctx_user_id()));
--> statement-breakpoint
CREATE POLICY trial_grants_insert ON coldoutbox.trial_grants FOR INSERT
  WITH CHECK (user_id = (SELECT coldoutbox.ctx_user_id()) AND workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
-- The operator's budget: no policy, so the runtime role reads and writes nothing directly.
ALTER TABLE coldoutbox.ai_budget_totals ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.ai_budget_days ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.ai_budget_reservations ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
INSERT INTO coldoutbox.ai_budget_totals (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
--> statement-breakpoint
-- Credit entries and payment events are append-only.
CREATE FUNCTION coldoutbox.append_only_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
BEGIN
  RAISE EXCEPTION 'This history is append-only.' USING ERRCODE = 'check_violation', CONSTRAINT = TG_TABLE_NAME || '_append_only';
END
$$;
--> statement-breakpoint
CREATE TRIGGER credit_entries_append_only BEFORE UPDATE OR DELETE ON coldoutbox.credit_entries
  FOR EACH ROW EXECUTE FUNCTION coldoutbox.append_only_guard();
--> statement-breakpoint
CREATE TRIGGER payment_events_append_only BEFORE UPDATE OR DELETE ON coldoutbox.payment_events
  FOR EACH ROW EXECUTE FUNCTION coldoutbox.append_only_guard();
--> statement-breakpoint
CREATE TRIGGER payment_refunds_append_only BEFORE UPDATE OR DELETE ON coldoutbox.payment_refunds
  FOR EACH ROW EXECUTE FUNCTION coldoutbox.append_only_guard();
--> statement-breakpoint
-- An order keeps what was sold and its provider references, and a paid order never becomes unpaid.
CREATE FUNCTION coldoutbox.payment_orders_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
BEGIN
  IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id OR NEW.operation_key IS DISTINCT FROM OLD.operation_key
     OR NEW.pack_id IS DISTINCT FROM OLD.pack_id OR NEW.units IS DISTINCT FROM OLD.units
     OR NEW.amount_minor IS DISTINCT FROM OLD.amount_minor OR NEW.currency IS DISTINCT FROM OLD.currency
     OR NEW.provider IS DISTINCT FROM OLD.provider OR NEW.environment IS DISTINCT FROM OLD.environment
     OR NEW.created_by IS DISTINCT FROM OLD.created_by OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR (OLD.provider_checkout_id IS NOT NULL AND NEW.provider_checkout_id IS DISTINCT FROM OLD.provider_checkout_id)
     OR (OLD.provider_payment_id IS NOT NULL AND NEW.provider_payment_id IS DISTINCT FROM OLD.provider_payment_id)
     OR (OLD.receipt_number IS NOT NULL AND NEW.receipt_number IS DISTINCT FROM OLD.receipt_number)
     OR NEW.refunded_minor < OLD.refunded_minor OR NEW.refunded_units < OLD.refunded_units THEN
    RAISE EXCEPTION 'An order keeps what was sold and its provider references.' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'payment_orders_guard';
  END IF;
  IF OLD.status IN ('paid', 'refunded') AND NEW.status NOT IN ('paid', 'refunded', 'review') THEN
    RAISE EXCEPTION 'A paid order never becomes unpaid.' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'payment_orders_guard';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER payment_orders_guard BEFORE UPDATE ON coldoutbox.payment_orders
  FOR EACH ROW EXECUTE FUNCTION coldoutbox.payment_orders_guard();
--> statement-breakpoint
-- A trial grant can only lose its network digest (retention), never be removed.
CREATE FUNCTION coldoutbox.trial_grants_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'A trial grant is kept.' USING ERRCODE = 'check_violation', CONSTRAINT = 'trial_grants_guard';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.identity_key IS DISTINCT FROM OLD.identity_key
     OR NEW.user_id IS DISTINCT FROM OLD.user_id OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
     OR NEW.units IS DISTINCT FROM OLD.units OR NEW.committed_micros IS DISTINCT FROM OLD.committed_micros
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.network_key IS NOT NULL THEN
    RAISE EXCEPTION 'A trial grant can only lose its network digest.' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'trial_grants_guard';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER trial_grants_guard BEFORE UPDATE OR DELETE ON coldoutbox.trial_grants
  FOR EACH ROW EXECUTE FUNCTION coldoutbox.trial_grants_guard();
--> statement-breakpoint
-- S07's AI task guard, now also keeping the reserved units and the regeneration flag.
CREATE OR REPLACE FUNCTION coldoutbox.ai_tasks_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
BEGIN
  IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.payer IS DISTINCT FROM OLD.payer OR NEW.provider IS DISTINCT FROM OLD.provider
     OR NEW.operation_key IS DISTINCT FROM OLD.operation_key OR NEW.campaign_id IS DISTINCT FROM OLD.campaign_id
     OR NEW.lead_id IS DISTINCT FROM OLD.lead_id OR NEW.step IS DISTINCT FROM OLD.step
     OR NEW.message_id IS DISTINCT FROM OLD.message_id OR NEW.requested_by IS DISTINCT FROM OLD.requested_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.units IS DISTINCT FROM OLD.units
     OR NEW.regenerate IS DISTINCT FROM OLD.regenerate THEN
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
-- Whether a trial already exists for this identity or network. Returns a code, never a row.
CREATE FUNCTION coldoutbox.trial_grant_conflict(p_identity text, p_network text) RETURNS text
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
BEGIN
  IF coldoutbox.ctx_user_id() IS NULL THEN
    RAISE EXCEPTION 'A trial check needs a signed-in person.' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF EXISTS (SELECT 1 FROM coldoutbox.trial_grants WHERE identity_key = p_identity) THEN
    RETURN 'identity';
  END IF;
  IF p_network IS NOT NULL AND EXISTS (SELECT 1 FROM coldoutbox.trial_grants WHERE network_key = p_network) THEN
    RETURN 'network';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION coldoutbox.trial_grant_conflict(text, text) FROM PUBLIC;
--> statement-breakpoint
-- Erase network digests whose retention ended. The grant itself stays (once per identity, for good).
CREATE FUNCTION coldoutbox.trial_prune_networks() RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  n integer;
BEGIN
  UPDATE coldoutbox.trial_grants SET network_key = NULL, network_expires_at = NULL
   WHERE network_expires_at IS NOT NULL AND network_expires_at < now();
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION coldoutbox.trial_prune_networks() FROM PUBLIC;
--> statement-breakpoint
-- Commit the trial allowance for a new grant of p_units drafts at the maximum cost, or say why not.
CREATE FUNCTION coldoutbox.ai_budget_grant_trial(p_units integer, p_max bigint, p_allowance bigint, p_total_limit bigint)
  RETURNS text
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  t coldoutbox.ai_budget_totals%ROWTYPE;
  need bigint;
BEGIN
  IF coldoutbox.ctx_user_id() IS NULL OR coldoutbox.ctx_workspace_id() IS NULL THEN
    RAISE EXCEPTION 'A trial grant needs a signed-in person in a workspace.' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_max IS NULL OR p_max <= 0 THEN
    RETURN 'cost_unknown';
  END IF;
  need := p_units::bigint * p_max;
  INSERT INTO coldoutbox.ai_budget_totals (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
  SELECT * INTO t FROM coldoutbox.ai_budget_totals WHERE id = 1 FOR UPDATE;
  IF t.paused THEN
    RETURN 'paused';
  END IF;
  IF t.trial_committed_micros + t.trial_reserved_micros + t.trial_spent_micros + need > p_allowance THEN
    RETURN 'trial_unfunded';
  END IF;
  IF t.trial_committed_micros + t.trial_reserved_micros + t.trial_spent_micros + t.paid_reserved_micros
     + t.paid_spent_micros + need > p_total_limit THEN
    RETURN 'total_limit';
  END IF;
  UPDATE coldoutbox.ai_budget_totals
     SET trial_committed_micros = trial_committed_micros + need, trial_grants = trial_grants + 1, updated_at = now()
   WHERE id = 1;
  RETURN 'ok';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION coldoutbox.ai_budget_grant_trial(integer, bigint, bigint, bigint) FROM PUBLIC;
--> statement-breakpoint
-- Reserve the maximum cost of one hosted request when it is accepted. Idempotent per task.
CREATE FUNCTION coldoutbox.ai_budget_reserve(p_task uuid, p_workspace uuid, p_user uuid, p_pool text, p_max bigint,
  p_total_limit bigint, p_daily_limit bigint, p_user_daily integer) RETURNS text
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  t coldoutbox.ai_budget_totals%ROWTYPE;
  d coldoutbox.ai_budget_days%ROWTYPE;
  today date := (now() AT TIME ZONE 'UTC')::date;
  used integer;
BEGIN
  IF p_workspace IS DISTINCT FROM coldoutbox.ctx_workspace_id() THEN
    RAISE EXCEPTION 'A budget reservation belongs to the current workspace.' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_pool NOT IN ('trial', 'purchased') THEN
    RAISE EXCEPTION 'Unknown budget pool.' USING ERRCODE = 'check_violation';
  END IF;
  IF p_max IS NULL OR p_max <= 0 THEN
    RETURN 'cost_unknown';
  END IF;
  INSERT INTO coldoutbox.ai_budget_totals (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
  SELECT * INTO t FROM coldoutbox.ai_budget_totals WHERE id = 1 FOR UPDATE;
  IF EXISTS (SELECT 1 FROM coldoutbox.ai_budget_reservations WHERE task_id = p_task) THEN
    RETURN 'ok';
  END IF;
  IF t.paused THEN
    RETURN 'paused';
  END IF;
  SELECT count(*) INTO used FROM coldoutbox.ai_budget_reservations WHERE user_id = p_user AND day = today;
  IF used >= p_user_daily THEN
    RETURN 'user_daily_limit';
  END IF;
  INSERT INTO coldoutbox.ai_budget_days (day) VALUES (today) ON CONFLICT (day) DO NOTHING;
  SELECT * INTO d FROM coldoutbox.ai_budget_days WHERE day = today FOR UPDATE;
  IF d.reserved_micros + d.spent_micros + p_max > p_daily_limit THEN
    RETURN 'daily_limit';
  END IF;
  IF p_pool = 'trial' THEN
    IF t.trial_committed_micros < p_max THEN
      RETURN 'trial_unfunded';
    END IF;
    UPDATE coldoutbox.ai_budget_totals
       SET trial_committed_micros = trial_committed_micros - p_max, trial_reserved_micros = trial_reserved_micros + p_max,
           updated_at = now()
     WHERE id = 1;
  ELSE
    IF t.trial_committed_micros + t.trial_reserved_micros + t.trial_spent_micros + t.paid_reserved_micros
       + t.paid_spent_micros + p_max > p_total_limit THEN
      RETURN 'total_limit';
    END IF;
    UPDATE coldoutbox.ai_budget_totals
       SET paid_reserved_micros = paid_reserved_micros + p_max, updated_at = now()
     WHERE id = 1;
  END IF;
  UPDATE coldoutbox.ai_budget_days SET reserved_micros = reserved_micros + p_max WHERE day = today;
  INSERT INTO coldoutbox.ai_budget_reservations (task_id, workspace_id, user_id, pool, day, reserved_micros)
  VALUES (p_task, p_workspace, p_user, p_pool, today, p_max);
  RETURN 'ok';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION coldoutbox.ai_budget_reserve(uuid, uuid, uuid, text, bigint, bigint, bigint, integer) FROM PUBLIC;
--> statement-breakpoint
-- Take one of the installation's concurrent hosted slots just before the provider is called.
-- 'busy' means try again shortly; nothing was sent.
CREATE FUNCTION coldoutbox.ai_budget_start(p_task uuid, p_workspace uuid, p_concurrency integer) RETURNS text
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  t coldoutbox.ai_budget_totals%ROWTYPE;
  r coldoutbox.ai_budget_reservations%ROWTYPE;
BEGIN
  IF p_workspace IS DISTINCT FROM coldoutbox.ctx_workspace_id() THEN
    RAISE EXCEPTION 'A budget reservation belongs to the current workspace.' USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO coldoutbox.ai_budget_totals (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
  SELECT * INTO t FROM coldoutbox.ai_budget_totals WHERE id = 1 FOR UPDATE;
  SELECT * INTO r FROM coldoutbox.ai_budget_reservations WHERE task_id = p_task FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'missing';
  END IF;
  IF r.workspace_id IS DISTINCT FROM p_workspace THEN
    RAISE EXCEPTION 'A budget reservation belongs to the current workspace.' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF r.state = 'running' THEN
    RETURN 'ok';
  END IF;
  IF r.state <> 'reserved' THEN
    RETURN 'done';
  END IF;
  IF t.paused THEN
    RETURN 'paused';
  END IF;
  IF t.in_flight >= p_concurrency THEN
    RETURN 'busy';
  END IF;
  UPDATE coldoutbox.ai_budget_totals SET in_flight = in_flight + 1, updated_at = now() WHERE id = 1;
  UPDATE coldoutbox.ai_budget_reservations SET state = 'running' WHERE task_id = p_task;
  RETURN 'ok';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION coldoutbox.ai_budget_start(uuid, uuid, integer) FROM PUBLIC;
--> statement-breakpoint
-- Settle a reservation: consumed (a saved draft), released (confirmed failure, known cost), lost
-- (closed without a result; the maximum is assumed spent) or held (outcome unknown, cost stays reserved).
-- Provider cost is recorded here, apart from the user's units. A cost above the maximum pauses hosted AI.
CREATE FUNCTION coldoutbox.ai_budget_finish(p_task uuid, p_workspace uuid, p_outcome text, p_actual bigint) RETURNS text
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  r coldoutbox.ai_budget_reservations%ROWTYPE;
  amount bigint;
  over boolean;
BEGIN
  IF p_workspace IS DISTINCT FROM coldoutbox.ctx_workspace_id() THEN
    RAISE EXCEPTION 'A budget reservation belongs to the current workspace.' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_outcome NOT IN ('consumed', 'released', 'lost', 'held') THEN
    RAISE EXCEPTION 'Unknown budget outcome.' USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO coldoutbox.ai_budget_totals (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
  PERFORM 1 FROM coldoutbox.ai_budget_totals WHERE id = 1 FOR UPDATE;
  SELECT * INTO r FROM coldoutbox.ai_budget_reservations WHERE task_id = p_task FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'missing';
  END IF;
  IF r.workspace_id IS DISTINCT FROM p_workspace THEN
    RAISE EXCEPTION 'A budget reservation belongs to the current workspace.' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF r.state IN ('settled', 'released') THEN
    RETURN 'done';
  END IF;
  IF p_outcome = 'held' THEN
    IF r.state IN ('reserved', 'running') THEN
      UPDATE coldoutbox.ai_budget_totals
         SET in_flight = in_flight - CASE WHEN r.state = 'running' THEN 1 ELSE 0 END, updated_at = now() WHERE id = 1;
      UPDATE coldoutbox.ai_budget_reservations SET state = 'held', actual_micros = coalesce(p_actual, actual_micros)
       WHERE task_id = p_task;
    END IF;
    RETURN 'held';
  END IF;
  amount := CASE
    WHEN p_outcome = 'lost' THEN greatest(r.reserved_micros, coalesce(p_actual, 0))
    WHEN p_outcome = 'consumed' THEN coalesce(p_actual, r.reserved_micros)
    ELSE coalesce(p_actual, 0)
  END;
  over := amount > r.reserved_micros;
  UPDATE coldoutbox.ai_budget_totals SET
    in_flight = in_flight - CASE WHEN r.state = 'running' THEN 1 ELSE 0 END,
    trial_reserved_micros = trial_reserved_micros - CASE WHEN r.pool = 'trial' THEN r.reserved_micros ELSE 0 END,
    trial_spent_micros = trial_spent_micros + CASE WHEN r.pool = 'trial' THEN amount ELSE 0 END,
    trial_committed_micros = trial_committed_micros
      + CASE WHEN r.pool = 'trial' AND p_outcome <> 'consumed' THEN r.reserved_micros ELSE 0 END,
    paid_reserved_micros = paid_reserved_micros - CASE WHEN r.pool = 'purchased' THEN r.reserved_micros ELSE 0 END,
    paid_spent_micros = paid_spent_micros + CASE WHEN r.pool = 'purchased' THEN amount ELSE 0 END,
    over_max_events = over_max_events + CASE WHEN over THEN 1 ELSE 0 END,
    paused = paused OR over,
    updated_at = now()
   WHERE id = 1;
  UPDATE coldoutbox.ai_budget_days
     SET reserved_micros = reserved_micros - r.reserved_micros, spent_micros = spent_micros + amount
   WHERE day = r.day;
  UPDATE coldoutbox.ai_budget_reservations
     SET state = CASE WHEN p_outcome = 'consumed' THEN 'settled' ELSE 'released' END, actual_micros = amount,
         settled_at = now()
   WHERE task_id = p_task;
  RETURN CASE WHEN over THEN 'over_max' ELSE 'ok' END;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION coldoutbox.ai_budget_finish(uuid, uuid, text, bigint) FROM PUBLIC;
--> statement-breakpoint
-- Installation-wide sums for deciding what to offer. No row, workspace or person is returned.
CREATE FUNCTION coldoutbox.ai_budget_status() RETURNS TABLE (
  trial_committed_micros bigint, trial_reserved_micros bigint, trial_spent_micros bigint,
  paid_reserved_micros bigint, paid_spent_micros bigint, in_flight integer, trial_grants integer,
  over_max_events integer, paused boolean, today_reserved_micros bigint, today_spent_micros bigint)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
  SELECT coalesce(t.trial_committed_micros, 0), coalesce(t.trial_reserved_micros, 0), coalesce(t.trial_spent_micros, 0),
         coalesce(t.paid_reserved_micros, 0), coalesce(t.paid_spent_micros, 0), coalesce(t.in_flight, 0),
         coalesce(t.trial_grants, 0), coalesce(t.over_max_events, 0), coalesce(t.paused, false),
         coalesce(d.reserved_micros, 0), coalesce(d.spent_micros, 0)
    FROM (SELECT 1) one
    LEFT JOIN coldoutbox.ai_budget_totals t ON t.id = 1
    LEFT JOIN coldoutbox.ai_budget_days d ON d.day = (now() AT TIME ZONE 'UTC')::date;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION coldoutbox.ai_budget_status() FROM PUBLIC;
--> statement-breakpoint
-- Operator only (not granted to the runtime role): resume hosted AI after a cost above the maximum was reviewed.
CREATE FUNCTION coldoutbox.ai_budget_resume() RETURNS void
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
  UPDATE coldoutbox.ai_budget_totals SET paused = false, updated_at = now() WHERE id = 1;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION coldoutbox.ai_budget_resume() FROM PUBLIC;
