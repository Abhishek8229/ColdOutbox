-- The exact version of each planned message when a campaign plan was approved, so a change that alters one
-- person's message (their details, a mailbox's link) returns that message for review. Backward compatible: a
-- new table; plan approvals made before it have no rows, so they keep counting only for campaigns already
-- launched (whose queued messages keep their own fingerprint checks) and must be approved again before a
-- first launch. Recovery: drop the table; no other table references it.
CREATE TABLE "coldoutbox"."campaign_plan_drafts" (
	"workspace_id" uuid NOT NULL,
	"campaign_id" uuid NOT NULL,
	"decision_id" uuid NOT NULL,
	"lead_id" uuid NOT NULL,
	"step" text NOT NULL,
	"fingerprint" text NOT NULL,
	CONSTRAINT "campaign_plan_drafts_pk" PRIMARY KEY("decision_id","lead_id","step"),
	CONSTRAINT "campaign_plan_drafts_step_check" CHECK (step in ('initial', 'follow_up_1', 'follow_up_2')),
	CONSTRAINT "campaign_plan_drafts_fingerprint_check" CHECK (fingerprint ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE "coldoutbox"."campaign_plan_drafts" ADD CONSTRAINT "campaign_plan_drafts_campaign_fk" FOREIGN KEY ("workspace_id","campaign_id") REFERENCES "coldoutbox"."campaigns"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."campaign_plan_drafts" ADD CONSTRAINT "campaign_plan_drafts_decision_fk" FOREIGN KEY ("decision_id") REFERENCES "coldoutbox"."campaign_decisions"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE coldoutbox.campaign_plan_drafts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coldoutbox.campaign_plan_drafts FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY campaign_plan_drafts_select ON coldoutbox.campaign_plan_drafts FOR SELECT
  USING (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
--> statement-breakpoint
CREATE POLICY campaign_plan_drafts_insert ON coldoutbox.campaign_plan_drafts FOR INSERT
  WITH CHECK (workspace_id = (SELECT coldoutbox.ctx_workspace_id()));
