-- Row security for global sending limits.
--
-- One workspace's data: enabled and forced, with default denial and the
-- transaction-local workspace context, like every other workspace table.
-- Recovery: the policy can be dropped and recreated without touching data.
-- Dropping the table of 0040 returns every domain and mailbox to the
-- platform default; the workspace limit stays in workspace_sending.
ALTER TABLE coldoutbox.sending_limits ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.sending_limits FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY sending_limits_workspace ON coldoutbox.sending_limits FOR ALL
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
