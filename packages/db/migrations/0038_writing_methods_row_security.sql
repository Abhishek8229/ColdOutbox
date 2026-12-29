-- Row security for saved email structures and External AI batches.
--
-- Both tables hold one workspace's data: enabled and forced, with default
-- denial and the transaction-local workspace context, like every other
-- workspace table. Recovery: these policies can be dropped and recreated
-- without touching any data. Dropping the two tables of 0037 removes only
-- saved structures and batch records; drafts are kept in campaign_draft_edits.
ALTER TABLE coldoutbox.email_structures ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.email_structures FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY email_structures_workspace ON coldoutbox.email_structures FOR ALL
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.campaign_external_batches ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.campaign_external_batches FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY campaign_external_batches_workspace ON coldoutbox.campaign_external_batches FOR ALL
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
