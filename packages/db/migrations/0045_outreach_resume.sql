-- Optional outreach resumption after a lead is restored from the Recycle Bin.
--
-- A resumed step is a new intent linked to the cancelled one it replaces (replaces_intent_id); the cancelled
-- row stays as history. Backward compatible: the column is nullable, every existing intent has it null, so the
-- original one-intent-per-step rule applies to them exactly as before, and a second index keeps at most one
-- live (not cancelled) intent per campaign step and person. Recovery: drop the two new indexes, the foreign
-- key and the column, and recreate send_intents_step_unique on (campaign_id, lead_id, step) where kind = 'campaign'
-- (possible only while no replacement rows exist).
DROP INDEX "coldoutbox"."send_intents_step_unique";--> statement-breakpoint
ALTER TABLE "coldoutbox"."send_intents" ADD COLUMN "replaces_intent_id" uuid;--> statement-breakpoint
ALTER TABLE "coldoutbox"."send_intents" ADD CONSTRAINT "send_intents_replaces_fk" FOREIGN KEY ("workspace_id","replaces_intent_id") REFERENCES "coldoutbox"."send_intents"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "send_intents_replaces_unique" ON "coldoutbox"."send_intents" USING btree ("replaces_intent_id") WHERE replaces_intent_id is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "send_intents_step_live_unique" ON "coldoutbox"."send_intents" USING btree ("campaign_id","lead_id","step") WHERE kind = 'campaign' and status <> 'cancelled';--> statement-breakpoint
CREATE UNIQUE INDEX "send_intents_step_unique" ON "coldoutbox"."send_intents" USING btree ("campaign_id","lead_id","step") WHERE kind = 'campaign' and replaces_intent_id is null;