-- S08 correction: force row security on the four cross-workspace tables of
-- 0029 (trial_grants, ai_budget_totals, ai_budget_days,
-- ai_budget_reservations), like every other customer table.
--
-- 0029 enabled row security on them without forcing it, so the table owner
-- (the role that owns the SECURITY DEFINER functions) bypassed it. Forcing it
-- alone would deny those functions too, so each table gets one policy that
-- admits only its owner role: inside an owner-owned function current_user is
-- that role, and the runtime role cannot become it. Nothing else changes:
-- - the runtime role still sees and creates only its own trial grant
--   (0029's policies) and still has no privilege on the budget tables;
-- - the trial conflict check, the digest prune and the budget functions keep
--   working because they run as the owner.
--
-- Recovery: dropping these policies and running
-- ALTER TABLE ... NO FORCE ROW LEVEL SECURITY returns to the 0029 state
-- without touching data.
CREATE POLICY trial_grants_owner_functions ON coldoutbox.trial_grants FOR ALL
  USING (current_user = (SELECT pg_catalog.pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c
                          WHERE c.oid = 'coldoutbox.trial_grants'::regclass))
  WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c
                               WHERE c.oid = 'coldoutbox.trial_grants'::regclass));
--> statement-breakpoint
ALTER TABLE coldoutbox.trial_grants FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY ai_budget_totals_owner_functions ON coldoutbox.ai_budget_totals FOR ALL
  USING (current_user = (SELECT pg_catalog.pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c
                          WHERE c.oid = 'coldoutbox.ai_budget_totals'::regclass))
  WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c
                               WHERE c.oid = 'coldoutbox.ai_budget_totals'::regclass));
--> statement-breakpoint
ALTER TABLE coldoutbox.ai_budget_totals FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY ai_budget_days_owner_functions ON coldoutbox.ai_budget_days FOR ALL
  USING (current_user = (SELECT pg_catalog.pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c
                          WHERE c.oid = 'coldoutbox.ai_budget_days'::regclass))
  WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c
                               WHERE c.oid = 'coldoutbox.ai_budget_days'::regclass));
--> statement-breakpoint
ALTER TABLE coldoutbox.ai_budget_days FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY ai_budget_reservations_owner_functions ON coldoutbox.ai_budget_reservations FOR ALL
  USING (current_user = (SELECT pg_catalog.pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c
                          WHERE c.oid = 'coldoutbox.ai_budget_reservations'::regclass))
  WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c
                               WHERE c.oid = 'coldoutbox.ai_budget_reservations'::regclass));
--> statement-breakpoint
ALTER TABLE coldoutbox.ai_budget_reservations FORCE ROW LEVEL SECURITY;
