-- S10 row security for Google Postmaster Tools.
--
-- Every Postmaster table holds one workspace's data: enabled and forced, with
-- default denial and the transaction-local workspace context, like every other
-- workspace table. A consent attempt is also readable and spendable by the
-- SHA-256 of the OAuth state Google sends back (the callback has no session),
-- exactly like mailbox consent attempts; it carries no credential, only a
-- sealed PKCE verifier.
--
-- Recovery: these policies can be dropped and recreated without touching any
-- data. Dropping the four tables of 0033 removes S10 data only; nothing else
-- references them.
ALTER TABLE coldoutbox.postmaster_connect_attempts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.postmaster_connect_attempts FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY postmaster_connect_attempts_workspace ON coldoutbox.postmaster_connect_attempts FOR ALL
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY postmaster_connect_attempts_state_select ON coldoutbox.postmaster_connect_attempts FOR SELECT
  USING (state_hash = (SELECT coldoutbox.ctx_text('coldoutbox.postmaster_state_hash')));
--> statement-breakpoint
CREATE POLICY postmaster_connect_attempts_state_update ON coldoutbox.postmaster_connect_attempts FOR UPDATE
  USING (state_hash = (SELECT coldoutbox.ctx_text('coldoutbox.postmaster_state_hash')))
  WITH CHECK (state_hash = (SELECT coldoutbox.ctx_text('coldoutbox.postmaster_state_hash')));
--> statement-breakpoint
ALTER TABLE coldoutbox.postmaster_connections ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.postmaster_connections FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY postmaster_connections_workspace ON coldoutbox.postmaster_connections FOR ALL
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.postmaster_domains ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.postmaster_domains FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY postmaster_domains_workspace ON coldoutbox.postmaster_domains FOR ALL
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.postmaster_daily_stats ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.postmaster_daily_stats FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY postmaster_daily_stats_workspace ON coldoutbox.postmaster_daily_stats FOR ALL
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
