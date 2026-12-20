-- S02 cleanup: row security for lead_activity, with the same rule as every
-- other workspace table. The runtime role may add links but never change or
-- remove them (see runtimeGrants in src/migrate.ts), like activity_events.
--
-- Recovery: the table only links existing events to leads. Dropping it loses
-- the per-lead view of bulk changes; the workspace history keeps every event.
ALTER TABLE coldoutbox.lead_activity ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.lead_activity FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY lead_activity_workspace ON coldoutbox.lead_activity FOR ALL
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
