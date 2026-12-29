-- Website codes keep their first mailbox, so past visit counts never move between mailboxes. Backward
-- compatible: a new table, filled from the current codes. Recovery: drop the table; older releases ignore it.
CREATE TABLE "coldoutbox"."attribution_code_history" (
	"workspace_id" uuid NOT NULL,
	"code" text NOT NULL,
	"mailbox_id" uuid NOT NULL,
	"first_used_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "attribution_code_history_pk" PRIMARY KEY("workspace_id","code")
);
--> statement-breakpoint
ALTER TABLE "coldoutbox"."attribution_code_history" ADD CONSTRAINT "attribution_code_history_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;

--> statement-breakpoint
INSERT INTO coldoutbox.attribution_code_history (workspace_id, code, mailbox_id, first_used_at)
  SELECT workspace_id, code, mailbox_id, created_at FROM coldoutbox.mailbox_attribution_codes
  ON CONFLICT DO NOTHING;
--> statement-breakpoint
ALTER TABLE coldoutbox.attribution_code_history ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.attribution_code_history FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY attribution_code_history_select ON coldoutbox.attribution_code_history FOR SELECT
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY attribution_code_history_insert ON coldoutbox.attribution_code_history FOR INSERT
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
