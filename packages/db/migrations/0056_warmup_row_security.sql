-- Row security for warm-up ramps and scheduled delivery tests (0055): one workspace's data, enabled and
-- forced, like every other workspace table. The worker's scheduler context may also read which workspaces
-- have a schedule (never write), then works inside each workspace.
--
-- Backward compatible: 0055 only adds tables and columns and widens one check, so the previous release
-- keeps working. Recovery: the policies can be dropped and recreated without touching data. Dropping the
-- two new tables removes ramps and schedules, which only lowers or stops sending-related settings; drop
-- ramps deliberately, because without them a mailbox returns to its normal limit.
ALTER TABLE coldoutbox.mailbox_ramps ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.mailbox_ramps FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY mailbox_ramps_workspace ON coldoutbox.mailbox_ramps FOR ALL
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.warmup_schedules ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.warmup_schedules FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY warmup_schedules_workspace ON coldoutbox.warmup_schedules FOR ALL
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY warmup_schedules_scheduler ON coldoutbox.warmup_schedules FOR SELECT
  USING ((SELECT coldoutbox.ctx_scheduler()));