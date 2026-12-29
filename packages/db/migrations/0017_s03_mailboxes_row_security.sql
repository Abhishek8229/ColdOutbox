-- S03 row security for mailboxes, sync state and the read-only inbox. Same
-- rules as every earlier workspace table: enabled and forced (the owner role
-- is bound too), default denial, transaction-local context. Every row is
-- reachable only inside its own workspace's context, with two narrow
-- additions:
--
--   coldoutbox.mailbox_state_hash  SHA-256 of the OAuth state a provider sent
--                                  back. Opens exactly that consent attempt,
--                                  so the callback can find the workspace it
--                                  belongs to before any other context is set.
--   coldoutbox.scheduler           'on' only in the worker's scheduler. Lets it
--                                  read the sync schedule (mailbox and
--                                  workspace IDs and due times, no mail data)
--                                  across workspaces. It then works on each
--                                  mailbox inside that workspace's context.
--
-- Recovery: these policies and functions can be dropped and recreated without
-- touching data. Dropping the tables of 0016 removes connected mailboxes and
-- kept conversations only; leads, imports and the activity history are not
-- affected.
CREATE FUNCTION coldoutbox.ctx_scheduler() RETURNS boolean
  LANGUAGE sql STABLE SET search_path = pg_catalog
  AS $$ SELECT coalesce(current_setting('coldoutbox.scheduler', true), '') = 'on' $$;
--> statement-breakpoint
ALTER TABLE coldoutbox.mailboxes ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.mailboxes FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY mailboxes_workspace ON coldoutbox.mailboxes FOR ALL
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.mailbox_aliases ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.mailbox_aliases FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY mailbox_aliases_workspace ON coldoutbox.mailbox_aliases FOR ALL
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.mailbox_credentials ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.mailbox_credentials FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY mailbox_credentials_workspace ON coldoutbox.mailbox_credentials FOR ALL
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.mailbox_sync_state ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.mailbox_sync_state FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY mailbox_sync_state_workspace ON coldoutbox.mailbox_sync_state FOR ALL
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.mailbox_folders ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.mailbox_folders FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY mailbox_folders_workspace ON coldoutbox.mailbox_folders FOR ALL
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.mailbox_access ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.mailbox_access FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY mailbox_access_workspace ON coldoutbox.mailbox_access FOR ALL
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.mail_conversations ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.mail_conversations FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY mail_conversations_workspace ON coldoutbox.mail_conversations FOR ALL
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.mail_messages ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.mail_messages FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY mail_messages_workspace ON coldoutbox.mail_messages FOR ALL
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.conversation_leads ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.conversation_leads FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY conversation_leads_workspace ON coldoutbox.conversation_leads FOR ALL
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.mail_match_reviews ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.mail_match_reviews FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY mail_match_reviews_workspace ON coldoutbox.mail_match_reviews FOR ALL
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.mail_dismissed ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.mail_dismissed FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY mail_dismissed_workspace ON coldoutbox.mail_dismissed FOR ALL
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
ALTER TABLE coldoutbox.mailbox_sync_schedule ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.mailbox_sync_schedule FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY mailbox_sync_schedule_workspace ON coldoutbox.mailbox_sync_schedule FOR ALL
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY mailbox_sync_schedule_scheduler ON coldoutbox.mailbox_sync_schedule FOR SELECT
  USING ((SELECT coldoutbox.ctx_scheduler()));
--> statement-breakpoint
ALTER TABLE coldoutbox.mailbox_connect_attempts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.mailbox_connect_attempts FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY mailbox_connect_attempts_workspace ON coldoutbox.mailbox_connect_attempts FOR ALL
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()))
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY mailbox_connect_attempts_state_select ON coldoutbox.mailbox_connect_attempts FOR SELECT
  USING (state_hash = (SELECT coldoutbox.ctx_text('coldoutbox.mailbox_state_hash')));
--> statement-breakpoint
CREATE POLICY mailbox_connect_attempts_state_update ON coldoutbox.mailbox_connect_attempts FOR UPDATE
  USING (state_hash = (SELECT coldoutbox.ctx_text('coldoutbox.mailbox_state_hash')))
  WITH CHECK (state_hash = (SELECT coldoutbox.ctx_text('coldoutbox.mailbox_state_hash')));
