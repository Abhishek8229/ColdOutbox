-- Row security for website attribution and website analytics.
--
-- Every table holds one workspace's data: enabled and forced, with default
-- denial and the transaction-local workspace context, like every other
-- workspace table. Recovery: these policies can be dropped and recreated
-- without touching any data. Dropping the five tables of 0035 removes only
-- attribution settings, mailbox codes and cached analytics; nothing else
-- references them.
ALTER TABLE coldoutbox.website_attribution ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.website_attribution FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY website_attribution_workspace ON coldoutbox.website_attribution FOR ALL
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.mailbox_attribution_codes ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.mailbox_attribution_codes FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY mailbox_attribution_codes_workspace ON coldoutbox.mailbox_attribution_codes FOR ALL
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.analytics_connections ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.analytics_connections FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY analytics_connections_workspace ON coldoutbox.analytics_connections FOR ALL
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.analytics_daily ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.analytics_daily FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY analytics_daily_workspace ON coldoutbox.analytics_daily FOR ALL
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.analytics_events ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.analytics_events FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY analytics_events_workspace ON coldoutbox.analytics_events FOR ALL
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
