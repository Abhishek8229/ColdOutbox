-- S02 row security for domain checks. Same rules as the other workspace
-- tables: enabled and forced, default denial, transaction-local context.
ALTER TABLE coldoutbox.domain_checks ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.domain_checks FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY domain_checks_workspace ON coldoutbox.domain_checks FOR ALL
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
